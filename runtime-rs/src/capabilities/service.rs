//! A temporary PostgreSQL for one check, inside that check's own sandbox.
//!
//! The sandbox has a loopback of its own and no way out, so the server needs no
//! port on this machine and nobody else can reach it. It lives on the memory,
//! processor time, disk and deadline of the check, and is gone with it, whatever
//! ends it: there is nothing to clean up. Two checks at once have two servers.
//!
//! The person who runs the worker says where the programs are, in
//! `EXECUTION_RUNTIME_POSTGRES` (the folder with `initdb`). Who may set a
//! repository's checks says which of them get one. An agent has no say in it.

use std::path::{Path, PathBuf};

use crate::capabilities::types::CapabilityError;
use crate::process::policy::ApprovedProcess;
use crate::sandbox::SandboxProfile;

/// What a check finds in its environment. No secret: only the check is there.
const DATABASE: [(&str, &str); 5] = [
    ("DATABASE_URL", "postgresql://check@127.0.0.1:5432/check"),
    ("PGHOST", "127.0.0.1"),
    ("PGPORT", "5432"),
    ("PGUSER", "check"),
    ("PGDATABASE", "check"),
];

/// Fixed text. The program and its arguments come after it as `"$@"`, so nothing
/// in them is read by the shell. Without `fsync` a crash would lose the data, and
/// with the sandbox it is gone in any case.
const SCRIPT: &str = r#"
bin=$1; shift
data=$TMPDIR/postgres
pg() { LD_LIBRARY_PATH=$bin/../lib "$@" >>"$data.log" 2>&1; }
pg "$bin/initdb" -D "$data" -U check -A trust -E UTF8 --no-locale --no-sync &&
pg "$bin/pg_ctl" -D "$data" -w -t 60 -l "$data.server.log" -o "-c listen_addresses=127.0.0.1 -c unix_socket_directories= -c fsync=off -c full_page_writes=off -c shared_buffers=16MB -c max_connections=50 -c dynamic_shared_memory_type=mmap" start &&
pg "$bin/createdb" check || {
  echo "The temporary PostgreSQL did not start. The check itself did not run." >&2
  tail -n 15 "$data.log" "$data.server.log" >&2
  exit 125
}
"$@"
code=$?
pg "$bin/pg_ctl" -D "$data" -m immediate stop
exit $code
"#;

pub struct Postgres {
    bin: PathBuf,
}

impl Postgres {
    /// What the operator configured, or none. A wrong setting stops the worker
    /// at its start and not a check later.
    pub fn configured() -> Result<Option<Self>, String> {
        match std::env::var("EXECUTION_RUNTIME_POSTGRES") {
            Ok(dir) if !dir.trim().is_empty() => Self::at(Path::new(dir.trim())).map(Some),
            _ => Ok(None),
        }
    }

    pub fn at(dir: &Path) -> Result<Self, String> {
        let bin = dir
            .canonicalize()
            .map_err(|e| format!("EXECUTION_RUNTIME_POSTGRES {}: {e}", dir.display()))?;
        for program in ["initdb", "pg_ctl", "postgres", "createdb"] {
            if !bin.join(program).is_file() {
                return Err(format!(
                    "EXECUTION_RUNTIME_POSTGRES {} has no {program}",
                    bin.display()
                ));
            }
        }
        Ok(Self { bin })
    }

    /// What the sandbox must be able to read: the whole installation.
    fn prefix(&self) -> PathBuf {
        let above = |n: usize| self.bin.ancestors().nth(n).map(Path::to_path_buf);
        // Debian: <prefix>/lib/postgresql/<version>/bin. Otherwise <prefix>/bin.
        let debian = above(2).is_some_and(|p| p.ends_with("lib/postgresql"));
        above(if debian { 4 } else { 1 }).unwrap_or_else(|| self.bin.clone())
    }
}

/// Puts the services in front of an approved program. Returns what else the
/// sandbox has to be able to read.
pub fn add(
    services: &[String],
    postgres: Option<&Postgres>,
    profile: SandboxProfile,
    approved: &mut ApprovedProcess,
) -> Result<Vec<PathBuf>, CapabilityError> {
    if services.is_empty() {
        return Ok(Vec::new());
    }
    if services != ["postgres"] {
        return Err(CapabilityError::invalid_input(
            "the only service there is, is postgres",
        ));
    }
    if profile != SandboxProfile::Test {
        return Err(CapabilityError::invalid_input(
            "only a check under the TEST profile gets a service",
        ));
    }
    let Some(postgres) = postgres else {
        return Err(CapabilityError::invalid_input(
            "this check needs a PostgreSQL, and the worker has none: set EXECUTION_RUNTIME_POSTGRES",
        ));
    };
    let program = std::mem::replace(&mut approved.program, PathBuf::from("/bin/sh"));
    let mut args = vec![
        "-c".to_string(),
        SCRIPT.to_string(),
        "check".to_string(),
        postgres.bin.to_string_lossy().into_owned(),
        program.to_string_lossy().into_owned(),
    ];
    args.append(&mut approved.args);
    approved.args = args;
    for (name, value) in DATABASE {
        approved.environment.insert(name.into(), value.into());
    }
    Ok(vec![postgres.prefix()])
}
