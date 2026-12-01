//! `alamo-bench forward`: a local port through `alamo-tunnel`, kept open
//! until the process is stopped, like `ssh -N -L`.
//!
//! The tunnel is measured by changing the transport and nothing else: the
//! same `launch` against the server's own port, against a port forwarded by
//! the system `ssh`, and against this one (docs/benchmarks.md). A process of
//! its own, as `ssh` is, so its peak RSS is the tunnel's.

use std::path::PathBuf;

use alamo_tunnel::{SshEndpoint, Tunnel, TunnelAuth, TunnelConfig, TunnelNet};

/// `host:port`, with a name for the error.
fn host_port(s: &str, what: &str) -> Result<(String, u16), String> {
    s.rsplit_once(':')
        .and_then(|(host, port)| Some((host.to_owned(), port.parse().ok()?)))
        .filter(|(host, _)| !host.is_empty())
        .ok_or_else(|| format!("{what}: expected host:port, got {s}"))
}

pub async fn run(
    ssh: &str,
    key: PathBuf,
    host_key: String,
    target: &str,
    listen: u16,
) -> Result<(), String> {
    let (user, bastion) = ssh
        .split_once('@')
        .ok_or_else(|| format!("--ssh: expected user@host:port, got {ssh}"))?;
    let (host, port) = host_port(bastion, "--ssh")?;
    let (target_host, target_port) = host_port(target, "--target")?;
    let tunnel = Tunnel::open_at(
        TunnelConfig {
            ssh: SshEndpoint {
                host,
                port,
                user: user.to_owned(),
                auth: TunnelAuth::Key {
                    path: key,
                    passphrase: None,
                },
                known_hosts: None,
                trusted_key: Some(host_key),
            },
            target_host,
            target_port,
        },
        Some(listen),
        TunnelNet::default(),
    )
    .await
    .map_err(|e| format!("tunnel: {e}"))?;
    println!(
        "forwarding 127.0.0.1:{} -> {target} via {ssh}",
        tunnel.local_port
    );
    std::future::pending::<()>().await;
    Ok(())
}
