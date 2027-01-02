//! The one way out of a sandbox, for programs that install dependencies.
//!
//! The sandbox keeps its empty network. In it, a program finds a proxy on its own
//! loopback; the listening socket was made inside and handed out, so this worker
//! answers on it. It connects to the hosts on its list, on port 443, and to nothing
//! else: no other name, no address, and no name that leads into a private network.
//! Programs that ignore the proxy reach nothing, as before.
//!
//! What is sent stays encrypted between the program and the registry, and is not
//! looked at. So this is for steps that run no code of a package or of the project.
//! The hosts share their machines with others; code that wanted to could tell one of
//! those machines another name than the one it asked for here.

use std::collections::BTreeMap;
use std::io;
use std::net::{IpAddr, SocketAddr};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::net::UnixStream as Socket;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub const PORT: u16 = 3128;
/// One installation brings in at most this, and sends out at most that.
const MAX_IN: u64 = 3 << 30;
const MAX_OUT: u64 = 32 << 20;
const MAX_HEAD: usize = 8 * 1024;
const MAX_CONNECTIONS: usize = 128;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const SILENCE: Duration = Duration::from_secs(60);

/// What went through, by host; and who was asked for and refused.
#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Traffic {
    pub received: BTreeMap<String, u64>,
    pub refused: BTreeMap<String, u64>,
}

pub struct Gate {
    hosts: &'static [&'static str],
    from_sandbox: Socket,
    traffic: Mutex<Traffic>,
    bytes_in: AtomicU64,
    bytes_out: AtomicU64,
}

/// Both ends: what the sandbox sends its socket through, and the gate.
pub fn open(hosts: &'static [&'static str]) -> io::Result<(OwnedFd, Arc<Gate>)> {
    let (ours, theirs) = Socket::pair()?;
    ours.set_nonblocking(true)?;
    let gate = Gate {
        hosts,
        from_sandbox: ours,
        traffic: Mutex::default(),
        bytes_in: AtomicU64::new(0),
        bytes_out: AtomicU64::new(0),
    };
    Ok((theirs.into(), Arc::new(gate)))
}

/// Room for one descriptor in a message, aligned as the kernel wants it.
#[repr(C)]
union Control {
    head: libc::cmsghdr,
    bytes: [u8; 64],
}

/// Runs between fork and exec: only calls that are allowed there, no allocation.
pub fn listen_inside(to_worker: RawFd) -> Result<(), i32> {
    // SAFETY: plain system calls on values that live in this frame.
    unsafe {
        let failed = || *libc::__errno_location();
        let listener = libc::socket(libc::AF_INET, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0);
        if listener < 0 {
            return Err(failed());
        }
        let mut address: libc::sockaddr_in = std::mem::zeroed();
        address.sin_family = libc::AF_INET as libc::sa_family_t;
        address.sin_port = PORT.to_be();
        address.sin_addr.s_addr = u32::from_be_bytes([127, 0, 0, 1]).to_be();
        let size = std::mem::size_of_val(&address) as libc::socklen_t;
        if libc::bind(listener, (&raw const address).cast(), size) != 0
            || libc::listen(listener, 128) != 0
        {
            return Err(failed());
        }
        let mut byte = [1u8];
        let mut part = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control: Control = std::mem::zeroed();
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &raw mut part;
        message.msg_iovlen = 1;
        message.msg_control = (&raw mut control).cast();
        message.msg_controllen = libc::CMSG_SPACE(size_of::<RawFd>() as u32) as _;
        let head = libc::CMSG_FIRSTHDR(&raw const message);
        (*head).cmsg_level = libc::SOL_SOCKET;
        (*head).cmsg_type = libc::SCM_RIGHTS;
        (*head).cmsg_len = libc::CMSG_LEN(size_of::<RawFd>() as u32) as _;
        libc::CMSG_DATA(head)
            .cast::<RawFd>()
            .write_unaligned(listener);
        let sent = libc::sendmsg(to_worker, &raw const message, 0);
        let result = if sent == 1 { Ok(()) } else { Err(failed()) };
        libc::close(listener);
        result
    }
}

fn receive(from: &Socket) -> io::Result<OwnedFd> {
    // SAFETY: the buffers outlive the call, and a descriptor that came is ours.
    unsafe {
        let mut byte = [0u8];
        let mut part = libc::iovec {
            iov_base: byte.as_mut_ptr().cast(),
            iov_len: 1,
        };
        let mut control: Control = std::mem::zeroed();
        let mut message: libc::msghdr = std::mem::zeroed();
        message.msg_iov = &raw mut part;
        message.msg_iovlen = 1;
        message.msg_control = (&raw mut control).cast();
        message.msg_controllen = size_of::<Control>() as _;
        if libc::recvmsg(from.as_raw_fd(), &raw mut message, libc::MSG_CMSG_CLOEXEC) < 0 {
            return Err(io::Error::last_os_error());
        }
        let head = libc::CMSG_FIRSTHDR(&raw const message);
        if head.is_null() || (*head).cmsg_type != libc::SCM_RIGHTS {
            return Err(io::Error::other("the sandbox sent no socket"));
        }
        let fd = libc::CMSG_DATA(head).cast::<RawFd>().read_unaligned();
        Ok(OwnedFd::from_raw_fd(fd))
    }
}

/// Only what is out there for everybody.
fn public(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(a) => {
            let [one, two, ..] = a.octets();
            !(a.is_private()
                || a.is_loopback()
                || a.is_link_local()
                || a.is_multicast()
                || a.is_documentation()
                || one == 0
                || one >= 240
                || (one == 100 && (64..128).contains(&two))
                || (one == 198 && (18..20).contains(&two)))
        }
        // The addresses given out so far; this leaves out every special range.
        IpAddr::V6(a) => a.segments()[0] & 0xe000 == 0x2000 && a.segments()[0] != 0x2002,
    }
}

impl Gate {
    pub fn traffic(&self) -> Traffic {
        self.traffic
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }

    fn count(&self, what: impl FnOnce(&mut Traffic)) {
        what(&mut self.traffic.lock().unwrap_or_else(|e| e.into_inner()));
    }

    /// Answers the sandbox until this is dropped.
    pub async fn serve(self: Arc<Self>) -> io::Error {
        let listener = loop {
            match receive(&self.from_sandbox) {
                Ok(fd) => break std::net::TcpListener::from(fd),
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                Err(e) => return e,
            }
        };
        let listener = match listener.set_nonblocking(true) {
            Ok(()) => TcpListener::from_std(listener),
            Err(e) => Err(e),
        };
        let listener = match listener {
            Ok(listener) => listener,
            Err(e) => return e,
        };
        let mut open = tokio::task::JoinSet::new();
        loop {
            while open.len() >= MAX_CONNECTIONS {
                open.join_next().await;
            }
            tokio::select! {
                Some(_) = open.join_next() => {}
                next = listener.accept() => match next {
                    Ok((program, _)) => {
                        let gate = Arc::clone(&self);
                        open.spawn(async move { gate.carry(program).await });
                    }
                    Err(e) => return e,
                }
            }
        }
    }

    async fn carry(&self, mut program: TcpStream) -> io::Result<()> {
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            if head.len() >= MAX_HEAD {
                return Ok(());
            }
            head.push(program.read_u8().await?);
        }
        let head = String::from_utf8_lossy(&head).into_owned();
        let asked = head.split(' ').nth(1).unwrap_or("").to_ascii_lowercase();
        let host = self
            .hosts
            .iter()
            .find(|host| head.starts_with("CONNECT ") && asked == format!("{host}:443"));
        let Some(host) = host else {
            let asked: String = asked.chars().take(100).collect();
            self.count(|t| {
                if t.refused.len() < 50 || t.refused.contains_key(&asked) {
                    *t.refused.entry(asked).or_default() += 1;
                }
            });
            let no =
                b"HTTP/1.1 403 Not a registry this worker may use\r\nContent-Length: 0\r\n\r\n";
            return program.write_all(no).await;
        };
        let found = tokio::net::lookup_host((*host, 443)).await;
        let addresses: Vec<SocketAddr> = found
            .map(|all| all.filter(|a| public(a.ip())).collect())
            .unwrap_or_default();
        let connecting = TcpStream::connect(addresses.as_slice());
        let Ok(Ok(registry)) = tokio::time::timeout(CONNECT_TIMEOUT, connecting).await else {
            let no = b"HTTP/1.1 502 The registry does not answer\r\nContent-Length: 0\r\n\r\n";
            return program.write_all(no).await;
        };
        program.write_all(b"HTTP/1.1 200 Connected\r\n\r\n").await?;
        let (from_program, to_program) = program.into_split();
        let (from_registry, to_registry) = registry.into_split();
        let out = pour(from_program, to_registry, &self.bytes_out, MAX_OUT, |_| ());
        let into = pour(from_registry, to_program, &self.bytes_in, MAX_IN, |n| {
            self.count(|t| *t.received.entry((*host).to_string()).or_default() += n);
        });
        // One side that has finished may still be listened to by the other.
        tokio::try_join!(out, into).map(|_| ())
    }
}

async fn pour(
    mut from: impl tokio::io::AsyncRead + Unpin,
    mut to: impl tokio::io::AsyncWrite + Unpin,
    so_far: &AtomicU64,
    most: u64,
    seen: impl Fn(u64),
) -> io::Result<()> {
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let read = tokio::time::timeout(SILENCE, from.read(&mut buffer)).await??;
        if read == 0 {
            return to.shutdown().await;
        }
        seen(read as u64);
        if so_far.fetch_add(read as u64, Ordering::Relaxed) + read as u64 > most {
            return Err(io::Error::other("more than one installation may move"));
        }
        to.write_all(&buffer[..read]).await?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_public_addresses_are_connected_to() {
        for no in [
            "127.0.0.1",
            "10.1.2.3",
            "192.168.1.1",
            "172.20.0.1",
            "169.254.169.254",
            "100.100.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "::1",
            "::",
            "fe80::1",
            "fd00::1",
            "::ffff:10.0.0.1",
            "ff02::1",
            "2002:7f00:1::",
        ] {
            assert!(!public(no.parse().unwrap()), "{no}");
        }
        for yes in ["104.16.1.34", "151.101.0.223", "2606:4700::6810:122"] {
            assert!(public(yes.parse().unwrap()), "{yes}");
        }
    }
}
