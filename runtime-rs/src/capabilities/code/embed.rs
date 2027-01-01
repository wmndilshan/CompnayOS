//! Text to vectors with a static embedding model (model2vec): the vector of a
//! text is the mean of its words' rows in one table. That needs no inference
//! engine, no GPU and no network, so private code never leaves the worker, and
//! embedding a function costs microseconds.
//!
//! The model is a folder with `model.safetensors` (one F16 table named
//! `embeddings`) and `tokenizer.json` (lower-case BERT WordPiece).

use std::collections::HashMap;
use std::path::Path;

use sha2::{Digest, Sha256};

/// Longest text of one section that is looked at, in word pieces.
const MAX_PIECES: usize = 512;
const MAX_WORD_CHARS: usize = 100;

pub struct Embedder {
    vocabulary: HashMap<Box<str>, u32>,
    table: Vec<u8>,
    dimensions: usize,
    /// Changes with the model, so vectors of two models are never compared.
    pub id: i32,
}

impl Embedder {
    pub fn load(folder: &Path) -> Result<Self, String> {
        let read = |name: &str| {
            std::fs::read(folder.join(name)).map_err(|e| format!("embedding model: {name}: {e}"))
        };
        let (model, tokenizer) = (read("model.safetensors")?, read("tokenizer.json")?);
        let id = Sha256::new()
            .chain_update(&model)
            .chain_update(&tokenizer)
            .finalize();
        Self::parse(
            model,
            &tokenizer,
            i32::from_le_bytes([id[0], id[1], id[2], id[3]]),
        )
        .ok_or_else(|| {
            "embedding model: not a model2vec F16 table with a lower-case WordPiece vocabulary"
                .into()
        })
    }

    fn parse(mut model: Vec<u8>, tokenizer: &[u8], id: i32) -> Option<Self> {
        let header = usize::try_from(u64::from_le_bytes(model.get(..8)?.try_into().ok()?)).ok()?;
        let data = header.checked_add(8)?;
        let tensors: serde_json::Value = serde_json::from_slice(model.get(8..data)?).ok()?;
        let tensor = &tensors["embeddings"];
        let number = |v: &serde_json::Value| usize::try_from(v.as_u64()?).ok();
        let (rows, dimensions) = (number(&tensor["shape"][0])?, number(&tensor["shape"][1])?);
        let (from, to) = (
            number(&tensor["data_offsets"][0])?.checked_add(data)?,
            number(&tensor["data_offsets"][1])?.checked_add(data)?,
        );
        let size = rows.checked_mul(dimensions)?.checked_mul(2)?;
        if tensor["dtype"] != "F16"
            || dimensions == 0
            || to > model.len()
            || to.checked_sub(from)? != size
        {
            return None;
        }
        model.truncate(to);
        model.drain(..from);

        let tokenizer: serde_json::Value = serde_json::from_slice(tokenizer).ok()?;
        if tokenizer["model"]["type"] != "WordPiece" || tokenizer["normalizer"]["lowercase"] != true
        {
            return None;
        }
        let vocabulary = tokenizer["model"]["vocab"].as_object()?;
        let vocabulary = vocabulary
            .iter()
            .map(|(word, row)| {
                let row = row.as_u64().filter(|row| *row < rows as u64)?;
                Some((word.as_str().into(), u32::try_from(row).ok()?))
            })
            .collect::<Option<_>>()?;
        Some(Self {
            vocabulary,
            table: model,
            dimensions,
            id,
        })
    }

    /// Unit length, scaled to bytes: the dot product of two of them orders texts
    /// as the cosine does. All zeros for a text without a known word.
    pub fn embed(&self, text: &str) -> Vec<i8> {
        let mut sum = vec![0f32; self.dimensions];
        for row in self.pieces(text) {
            let at = row as usize * self.dimensions * 2;
            let row = &self.table[at..at + self.dimensions * 2];
            for (total, half) in sum.iter_mut().zip(row.chunks_exact(2)) {
                *total += from_half(u16::from_le_bytes([half[0], half[1]]));
            }
        }
        let length = sum
            .iter()
            .map(|x| x * x)
            .sum::<f32>()
            .sqrt()
            .max(f32::MIN_POSITIVE);
        #[allow(clippy::cast_possible_truncation)] // within -127..=127
        sum.iter()
            .map(|x| (x / length * 127.0).round() as i8)
            .collect()
    }

    fn pieces(&self, text: &str) -> Vec<u32> {
        let mut out = Vec::new();
        let mut word = String::new();
        // shortcut: accents are kept, so an accented word can miss its row; strip
        // them when repositories with such prose matter.
        for c in text.chars().chain([' ']) {
            let alone = c.is_ascii_punctuation()
                || (!c.is_alphanumeric() && !c.is_whitespace() && !c.is_control());
            if !alone && !c.is_whitespace() && !c.is_control() {
                word.extend(c.to_lowercase());
                continue;
            }
            self.split(&word, &mut out);
            word.clear();
            if alone {
                self.split(c.encode_utf8(&mut [0; 4]), &mut out);
            }
            if out.len() >= MAX_PIECES {
                out.truncate(MAX_PIECES);
                break;
            }
        }
        out
    }

    /// The longest known pieces from left to right. A word with an unknown rest
    /// says nothing, as in the original tokenizer.
    fn split(&self, word: &str, out: &mut Vec<u32>) {
        if word.is_empty() || word.chars().count() > MAX_WORD_CHARS {
            return;
        }
        let known = out.len();
        let mut from = 0;
        let mut piece = String::new();
        while from < word.len() {
            let ends = word[from..]
                .char_indices()
                .map(|(i, c)| from + i + c.len_utf8());
            let found = ends.rev().find_map(|end| {
                piece.clear();
                if from > 0 {
                    piece.push_str("##");
                }
                piece.push_str(&word[from..end]);
                self.vocabulary.get(piece.as_str()).map(|row| (end, *row))
            });
            let Some((end, row)) = found else {
                out.truncate(known);
                return;
            };
            out.push(row);
            from = end;
        }
    }
}

/// `stored` is a vector as it was written to the index.
pub fn similarity(wanted: &[i8], stored: &[u8]) -> i32 {
    wanted
        .iter()
        .zip(stored)
        .map(|(a, b)| i32::from(*a) * i32::from(b.cast_signed()))
        .sum()
}

fn from_half(half: u16) -> f32 {
    let sign = u32::from(half & 0x8000) << 16;
    let rest = u32::from(half & 0x7fff);
    if rest < 0x0400 {
        // Zero and numbers too small for the usual form.
        #[allow(clippy::cast_precision_loss)] // below 1024
        let value = rest as f32 / 16_777_216.0;
        return if sign == 0 { value } else { -value };
    }
    f32::from_bits(sign | ((rest << 13) + 0x3800_0000))
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// A model whose rows are given by hand.
    pub fn model(folder: &Path, words: &[(&str, [u16; 2])]) -> Embedder {
        let data: Vec<u8> = words
            .iter()
            .flat_map(|(_, row)| row.iter().flat_map(|h| h.to_le_bytes()))
            .collect();
        let header = serde_json::json!({ "embeddings": { "dtype": "F16", "shape": [words.len(), 2], "data_offsets": [0, data.len()] } }).to_string();
        let mut file = (header.len() as u64).to_le_bytes().to_vec();
        file.extend(header.as_bytes());
        file.extend(data);
        std::fs::write(folder.join("model.safetensors"), file).unwrap();
        let vocabulary: HashMap<&str, usize> = words
            .iter()
            .enumerate()
            .map(|(i, (w, _))| (*w, i))
            .collect();
        let tokenizer = serde_json::json!({ "normalizer": { "lowercase": true }, "model": { "type": "WordPiece", "vocab": vocabulary } });
        std::fs::write(folder.join("tokenizer.json"), tokenizer.to_string()).unwrap();
        Embedder::load(folder).unwrap()
    }

    const ONE: u16 = 0x3c00;

    #[test]
    fn words_are_split_into_the_longest_known_pieces_and_averaged() {
        let dir = tempfile::tempdir().unwrap();
        let m = model(
            dir.path(),
            &[
                ("send", [ONE, 0]),
                ("##er", [0, ONE]),
                ("s", [0, 0]),
                ("(", [0, 0xbc00]),
            ],
        );
        assert_eq!(m.pieces("Sender( send"), [0, 1, 3, 0]);
        assert_eq!(
            m.pieces("sendxyz"),
            [0u32; 0],
            "an unknown rest drops the word"
        );
        assert_eq!(m.embed("send"), [127, 0]);
        assert_eq!(m.embed("sender"), [90, 90]);
        assert_eq!(m.embed("nothing"), [0, 0]);
        let stored: Vec<u8> = m
            .embed("sender")
            .into_iter()
            .map(i8::cast_unsigned)
            .collect();
        assert_eq!(similarity(&m.embed("send"), &stored), 127 * 90);
        assert_eq!(similarity(&m.embed("("), &stored), -127 * 90);
    }

    #[test]
    fn half_floats_are_read_exactly() {
        for (half, value) in [
            (ONE, 1.0),
            (0xc000, -2.0),
            (0x3555, 0.333_251_95),
            (0x0001, 5.960_464_5e-8),
            (0, 0.0),
        ] {
            assert_eq!(from_half(half), value);
        }
    }

    #[test]
    fn a_damaged_model_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        model(dir.path(), &[("a", [ONE, 0])]);
        let file = dir.path().join("model.safetensors");
        let whole = std::fs::read(&file).unwrap();
        for cut in [0, 7, 20, whole.len() - 1] {
            std::fs::write(&file, &whole[..cut]).unwrap();
            assert!(Embedder::load(dir.path()).is_err(), "cut at {cut}");
        }
    }
}
