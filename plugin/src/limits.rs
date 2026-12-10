//! Caps on open connections, so one device on the network can't use them
//! all up before it has even shown a token.

use std::collections::HashMap;
use std::io;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

/// Connections open at once, from everyone together.
pub const MAX_TOTAL: usize = 64;
/// Connections open at once from one address (a browser opens about six).
pub const MAX_PER_IP: usize = 10;

#[derive(Default)]
struct Counts {
    total: usize,
    per_ip: HashMap<IpAddr, usize>,
}

#[derive(Clone, Default)]
pub struct Limits(Arc<Mutex<Counts>>);

/// One open connection; dropping it frees the slot.
pub struct Permit {
    limits: Limits,
    ip: IpAddr,
}

impl Limits {
    pub fn acquire(&self, ip: IpAddr) -> Option<Permit> {
        let ip = ip.to_canonical();
        let mut c = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let n = c.per_ip.get(&ip).copied().unwrap_or(0);
        if c.total >= MAX_TOTAL || n >= MAX_PER_IP {
            return None;
        }
        c.total += 1;
        c.per_ip.insert(ip, n + 1);
        Some(Permit { limits: self.clone(), ip })
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut c = self.limits.0.lock().unwrap_or_else(|e| e.into_inner());
        c.total -= 1;
        if let Some(n) = c.per_ip.get_mut(&self.ip) {
            *n -= 1;
            if *n == 0 {
                c.per_ip.remove(&self.ip);
            }
        }
    }
}

/// A connection that holds its permit for as long as it's open, including
/// after it becomes a WebSocket.
pub struct Counted<T> {
    pub inner: T,
    pub _permit: Permit,
}

impl<T: AsyncRead + Unpin> AsyncRead for Counted<T> {
    fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for Counted<T> {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write_vectored(cx, bufs)
    }
    fn is_write_vectored(&self) -> bool {
        self.inner.is_write_vectored()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_per_address_and_in_total() {
        let limits = Limits::default();
        let a: IpAddr = "192.168.1.5".parse().unwrap();
        let mapped: IpAddr = "::ffff:192.168.1.5".parse().unwrap();
        let mut held: Vec<Permit> = (0..MAX_PER_IP).map(|_| limits.acquire(a).unwrap()).collect();
        assert!(limits.acquire(mapped).is_none(), "same address over IPv6-mapped IPv4");
        held.pop();
        assert!(limits.acquire(a).is_some());

        let others: Vec<Permit> = (0..MAX_TOTAL - held.len())
            .map(|i| limits.acquire(IpAddr::from([10, 0, (i / 200) as u8, (i % 200) as u8])).unwrap())
            .collect();
        assert!(limits.acquire("10.9.9.9".parse().unwrap()).is_none());
        drop(others);
        drop(held);
        assert_eq!(limits.0.lock().unwrap().total, 0);
        assert!(limits.0.lock().unwrap().per_ip.is_empty());
    }
}
