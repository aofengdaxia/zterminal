//! Service decisions. Only the daemon calls this entry point.
use zterminal_protocol::{Operation, PROTOCOL_VERSION, Request, Response, Status};

pub fn handle(request: Request) -> Response {
    if request.protocol_version != PROTOCOL_VERSION {
        return Response::UnsupportedVersion;
    }
    match request.operation {
        Operation::Status => Response::Status(Status {
            protocol_version: PROTOCOL_VERSION,
            service_version: env!("CARGO_PKG_VERSION")
                .parse()
                .expect("Cargo package version"),
        }),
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
