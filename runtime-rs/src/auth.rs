//! Who may call the worker. Every request must carry the control plane's token:
//! the worker runs programs, and a port on this machine is open to every local
//! user and process, not only to the control plane.
//!
//! The token is `EXECUTION_RUNTIME_TOKEN`. Without it, a worker on a loopback
//! address makes one and leaves it in a file only this user can read, where the
//! control plane (same user) finds it. Any other address needs the variable.

use std::io::{Read, Write};
use std::net::SocketAddr;
use std::os::unix::fs::OpenOptionsExt;
use std::path::PathBuf;

use sha2::{Digest, Sha256};
use tonic::{Request, Status};

pub const TOKEN_HEADER: &str = "x-companyos-token";
const MIN_TOKEN: usize = 32;

/// Same place in `src/lib/os/infrastructure/worker-token.ts`.
fn token_file(port: u16) -> PathBuf {
    // SAFETY: getuid has no preconditions and cannot fail.
    let uid = unsafe { libc::getuid() };
    PathBuf::from(format!("/run/user/{uid}/companyos/worker-{port}.token"))
}

pub fn establish(addr: SocketAddr) -> Result<Authenticator, Box<dyn std::error::Error>> {
    if let Ok(token) = std::env::var("EXECUTION_RUNTIME_TOKEN") {
        if token.len() < MIN_TOKEN {
            return Err(
                format!("EXECUTION_RUNTIME_TOKEN needs at least {MIN_TOKEN} characters").into(),
            );
        }
        return Ok(Authenticator::new(&token));
    }
    if !addr.ip().is_loopback() {
        return Err(format!(
            "{addr} is reachable from other machines: set EXECUTION_RUNTIME_TOKEN"
        )
        .into());
    }
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();

    let path = token_file(addr.port());
    let explain = |error: std::io::Error| {
        format!(
            "no place for the worker token at {} ({error}): set EXECUTION_RUNTIME_TOKEN",
            path.display()
        )
    };
    std::fs::DirBuilder::new()
        .recursive(true)
        .create(path.parent().expect("the path has a folder"))
        .map_err(explain)?;
    // A new file each time, so the mode below always applies.
    let _ = std::fs::remove_file(&path);
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .and_then(|mut file| file.write_all(token.as_bytes()))
        .map_err(explain)?;
    Ok(Authenticator::new(&token))
}

#[derive(Clone)]
pub struct Authenticator {
    expected: [u8; 32],
}

impl Authenticator {
    fn new(token: &str) -> Self {
        Self {
            expected: Sha256::digest(token).into(),
        }
    }

    /// Compares digests, so the time taken says nothing about the token.
    fn accepts(&self, given: Option<&[u8]>) -> bool {
        given.is_some_and(|given| <[u8; 32]>::from(Sha256::digest(given)) == self.expected)
    }
}

impl tonic::service::Interceptor for Authenticator {
    fn call(&mut self, request: Request<()>) -> Result<Request<()>, Status> {
        if self.accepts(request.metadata().get(TOKEN_HEADER).map(|v| v.as_bytes())) {
            return Ok(request);
        }
        Err(Status::unauthenticated(
            "the worker token is missing or wrong",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tonic::service::Interceptor;

    #[test]
    fn only_the_exact_token_is_accepted() {
        let mut auth = Authenticator::new("0123456789abcdef0123456789abcdef");
        let call = |auth: &mut Authenticator, token: Option<&str>| {
            let mut request = Request::new(());
            if let Some(token) = token {
                request
                    .metadata_mut()
                    .insert(TOKEN_HEADER, token.parse().unwrap());
            }
            auth.call(request).is_ok()
        };
        assert!(call(&mut auth, Some("0123456789abcdef0123456789abcdef")));
        assert!(!call(&mut auth, Some("0123456789abcdef0123456789abcdeF")));
        assert!(!call(&mut auth, Some("")));
        assert!(!call(&mut auth, None));
    }

    #[test]
    fn an_address_other_machines_can_reach_needs_a_configured_token() {
        if std::env::var_os("EXECUTION_RUNTIME_TOKEN").is_none() {
            assert!(establish("0.0.0.0:1".parse().unwrap()).is_err());
        }
    }
}
