//! Shared policy and service decisions. The daemon owns request dispatch.
pub mod audit;
pub mod history;
mod inventory;
pub mod manuals;
pub mod output;
pub mod tasks;
pub use inventory::{AccessError, Host, Inventory, TrustedHost, valid_id};
use zterminal_protocol::{Operation, PROTOCOL_VERSION, Request, Response, Status};

pub fn status() -> Status {
    Status {
        protocol_version: PROTOCOL_VERSION,
        service_version: env!("CARGO_PKG_VERSION")
            .parse()
            .expect("Cargo package version"),
    }
}

pub fn handle(request: Request) -> Response {
    if request.protocol_version != PROTOCOL_VERSION {
        return Response::UnsupportedVersion;
    }
    match request.operation {
        Operation::ListHosts => Response::Denied,
        Operation::Status => Response::Status(status()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_version_before_dispatch() {
        let request = |protocol_version| Request {
            protocol_version,
            operation: Operation::Status,
        };
        assert!(matches!(handle(request(0)), Response::UnsupportedVersion));
        assert!(matches!(
            handle(request(PROTOCOL_VERSION)),
            Response::Status(_)
        ));
    }
}
