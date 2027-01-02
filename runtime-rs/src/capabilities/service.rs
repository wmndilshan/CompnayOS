//! What a check or a terminal needs beside it: a database, a cache, the
//! application's own server or worker.
//!
//! All of it runs inside the sandbox of the one that asked. The sandbox has a
//! loopback of its own and no way out, so a service needs no port on this machine,
//! nobody else can reach it, and it can reach nothing outside. It lives on the
//! memory, processor time, disk and deadline of the sandbox and is gone with it,
//! whatever ends it: there is nothing to clean up, and two at once do not meet.
//!
//! They start one after the other, in the order given; the next one only when the
//! one before listens on its port.
//!
//! The person who runs the worker says where PostgreSQL and Redis are
//! (`EXECUTION_RUNTIME_POSTGRES`, the folder with `initdb`, and
//! `EXECUTION_RUNTIME_REDIS`, the server itself). Who may set a repository's checks
//! says which services they get. An agent has no say in it.

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use crate::capabilities::types::CapabilityError;
use crate::process::policy::{ApprovedProcess, ProcessPolicy};
use crate::sandbox::SandboxProfile;

const MAX_SERVICES: usize = 8;

/// One service of a request: `"postgres"`, `"redis"`, or a program of the project.
#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(untagged)]
pub enum Service {
    Known(String),
    Own(OwnService),
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub struct OwnService {
    name: String,
    /// An alias of the allowlist, as for any program.
    program: String,
    #[serde(default)]
    args: Vec<String>,
    /// It is ready when it listens here. Without one it is not waited for.
    #[serde(default)]
    port: Option<u16>,
    #[serde(default)]
    environment: BTreeMap<String, String>,
}

/// What a check finds in its environment. No secret: only the check is there.
const DATABASE: [(&str, &str); 5] = [
    ("DATABASE_URL", "postgresql://check@127.0.0.1:5432/check"),
    ("PGHOST", "127.0.0.1"),
    ("PGPORT", "5432"),
    ("PGUSER", "check"),
    ("PGDATABASE", "check"),
];

/// `wait` looks at the sockets of this sandbox: `0A` is a socket that listens.
const BEGIN: &str = r#"
logs=$TMPDIR/services; mkdir -p "$logs"
failed() {
  echo "The service $1 did not start. The check itself did not run." >&2
  tail -n 20 "$logs/$1.log" >&2
  exit 125
}
ready() {
  at=$(printf ':%04X [0-9A-F]*:0000 0A' "$2"); tries=0
  until grep -qs "$at" /proc/net/tcp /proc/net/tcp6; do
    kill -0 "$3" 2>/dev/null || failed "$1"
    tries=$((tries + 1)); [ "$tries" -lt 600 ] || failed "$1"
    sleep 0.1
  done
}
"#;

/// Without `fsync` a crash would lose the data, and with the sandbox it is gone in
/// any case.
const POSTGRES: &str = r#"
data=$TMPDIR/postgres
pg() { LD_LIBRARY_PATH=$bin/../lib "$@" >>"$logs/postgres.log" 2>&1; }
pg "$bin/initdb" -D "$data" -U check -A trust -E UTF8 --no-locale --no-sync &&
pg "$bin/pg_ctl" -D "$data" -w -t 60 -l "$logs/postgres.log" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c full_page_writes=off -c shared_buffers=16MB -c max_connections=50 -c dynamic_shared_memory_type=mmap" start &&
pg "$bin/createdb" check || failed postgres
"#;

const END: &str = r#"
"$@"
code=$?
if [ "$code" -ne 0 ]; then
  for log in "$logs"/*.log; do
    name=$(basename "$log" .log)
    [ "$name" = postgres ] || { echo "--- the last lines of the service $name:" >&2; tail -n 15 "$log" >&2; }
  done
fi
exit $code
"#;

/// What the operator of this worker offers.
#[derive(Default)]
pub struct Offer {
    postgres: Option<PathBuf>,
    redis: Option<PathBuf>,
}

impl Offer {
    /// A wrong setting stops the worker at its start and not a check later.
    pub fn configured() -> Result<Self, String> {
        let setting = |name: &str| {
            let value = std::env::var(name).unwrap_or_default();
            (!value.trim().is_empty()).then(|| PathBuf::from(value.trim()))
        };
        Self::at(
            setting("EXECUTION_RUNTIME_POSTGRES").as_deref(),
            setting("EXECUTION_RUNTIME_REDIS").as_deref(),
        )
    }

    pub fn at(postgres: Option<&Path>, redis: Option<&Path>) -> Result<Self, String> {
        let real = |name: &str, path: &Path| {
            path.canonicalize()
                .map_err(|e| format!("{name} {}: {e}", path.display()))
        };
        let postgres = postgres
            .map(|p| real("EXECUTION_RUNTIME_POSTGRES", p))
            .transpose()?;
        for program in ["initdb", "pg_ctl", "postgres", "createdb"] {
            if let Some(bin) = postgres.as_ref().filter(|b| !b.join(program).is_file()) {
                return Err(format!(
                    "EXECUTION_RUNTIME_POSTGRES {} has no {program}",
                    bin.display()
                ));
            }
        }
        let redis = redis
            .map(|p| real("EXECUTION_RUNTIME_REDIS", p))
            .transpose()?;
        if let Some(path) = redis.as_ref().filter(|p| !p.is_file()) {
            return Err(format!(
                "EXECUTION_RUNTIME_REDIS {} is no program",
                path.display()
            ));
        }
        Ok(Self { postgres, redis })
    }
}

/// What the sandbox must be able to read: the whole installation.
fn installation(bin: &Path) -> PathBuf {
    let above = |n: usize| bin.ancestors().nth(n).map(Path::to_path_buf);
    // Debian: <prefix>/lib/postgresql/<version>/bin. Otherwise <prefix>/bin.
    let debian = above(2).is_some_and(|p| p.ends_with("lib/postgresql"));
    above(if debian { 4 } else { 1 }).unwrap_or_else(|| bin.to_path_buf())
}

/// One word for the shell, whatever is in it.
fn word(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

fn invalid(why: impl Into<String>) -> CapabilityError {
    CapabilityError::invalid_input(why)
}

impl OwnService {
    fn start(&self, policy: &ProcessPolicy) -> Result<String, CapabilityError> {
        let plain = |s: &str, more: &str| {
            !s.is_empty()
                && s.len() <= 40
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || more.contains(c))
        };
        if !plain(&self.name, "-") || ["postgres", "redis"].contains(&self.name.as_str()) {
            return Err(invalid(format!(
                "{:?} cannot be the name of a service",
                self.name
            )));
        }
        let program = policy
            .path_of(&self.program)
            .filter(|_| self.program == "python3" || policy.aliases().contains(&self.program))
            .ok_or_else(|| {
                invalid(format!(
                    "the service {} runs {:?}, which is not an allowed program",
                    self.name, self.program
                ))
            })?;
        let mut line = "env".to_string();
        for (name, value) in &self.environment {
            // What decides which code a program loads is not for a setting.
            if !plain(name, "_") || name == "PATH" || name.starts_with("LD_") {
                return Err(invalid(format!("{name:?} cannot be set for a service")));
            }
            let _ = write!(line, " {}", word(&format!("{name}={value}")));
        }
        for part in std::iter::once(&program.to_string_lossy().into_owned()).chain(&self.args) {
            if part.contains('\0') {
                return Err(invalid("an argument holds a NUL byte"));
            }
            let _ = write!(line, " {}", word(part));
        }
        let name = &self.name;
        let _ = writeln!(line, " </dev/null >\"$logs/{name}.log\" 2>&1 &");
        if let Some(port) = self.port {
            let _ = writeln!(line, "ready {name} {port} $!");
        }
        Ok(line)
    }
}

/// Puts the services in front of an approved program. Returns what else the
/// sandbox has to be able to read.
pub fn add(
    services: &[Service],
    offer: &Offer,
    policy: &ProcessPolicy,
    profile: SandboxProfile,
    approved: &mut ApprovedProcess,
) -> Result<Vec<PathBuf>, CapabilityError> {
    if services.is_empty() {
        return Ok(Vec::new());
    }
    if !matches!(profile, SandboxProfile::Test | SandboxProfile::Terminal) {
        return Err(invalid(
            "only a check under the TEST profile, or a terminal, gets services",
        ));
    }
    if services.len() > MAX_SERVICES {
        return Err(invalid(format!("more than {MAX_SERVICES} services")));
    }
    let mut script = BEGIN.to_string();
    let mut readable = Vec::new();
    let mut seen = Vec::new();
    for service in services {
        let name = match service {
            Service::Known(name) => name.as_str(),
            Service::Own(own) => own.name.as_str(),
        };
        if seen.contains(&name) {
            return Err(invalid(format!("the service {name} is there twice")));
        }
        seen.push(name);
        let missing = |setting: &str| {
            invalid(format!(
                "this needs {name}, and the worker has none: set {setting}"
            ))
        };
        match service {
            Service::Own(own) => {
                script += &own.start(policy)?;
                if let Some(port) = own.port {
                    let name = own.name.to_ascii_uppercase().replace('-', "_");
                    let url = format!("http://127.0.0.1:{port}");
                    approved.environment.insert(format!("{name}_URL"), url);
                }
            }
            Service::Known(known) if known == "postgres" => {
                let bin = offer
                    .postgres
                    .as_ref()
                    .ok_or_else(|| missing("EXECUTION_RUNTIME_POSTGRES"))?;
                let _ = write!(script, "bin={}{POSTGRES}", word(&bin.to_string_lossy()));
                readable.push(installation(bin));
                for (name, value) in DATABASE {
                    approved.environment.insert(name.into(), value.into());
                }
            }
            Service::Known(known) if known == "redis" => {
                let server = offer
                    .redis
                    .as_ref()
                    .ok_or_else(|| missing("EXECUTION_RUNTIME_REDIS"))?;
                let prefix = server.parent().and_then(Path::parent).unwrap_or(server);
                let _ = writeln!(
                    script,
                    "LD_LIBRARY_PATH={} {} --port 6379 --bind 127.0.0.1 --save '' --appendonly no --dir \"$TMPDIR\" </dev/null >\"$logs/redis.log\" 2>&1 &\nready redis 6379 $!",
                    word(&prefix.join("lib").to_string_lossy()),
                    word(&server.to_string_lossy())
                );
                readable.push(prefix.to_path_buf());
                let url = "redis://127.0.0.1:6379".to_string();
                approved.environment.insert("REDIS_URL".into(), url);
            }
            Service::Known(other) => {
                return Err(invalid(format!(
                    "there is no service {other:?}: postgres, redis, or a program of the project"
                )));
            }
        }
    }
    // A terminal takes the place of the launcher, so that it owns its keyboard.
    script += if profile == SandboxProfile::Terminal {
        "exec \"$@\"\n"
    } else {
        END
    };
    let program = std::mem::replace(&mut approved.program, PathBuf::from("/bin/sh"));
    let mut args = vec![
        "-c".to_string(),
        script,
        "services".to_string(),
        program.to_string_lossy().into_owned(),
    ];
    args.append(&mut approved.args);
    approved.args = args;
    Ok(readable)
}
