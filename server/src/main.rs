use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    match std::env::args().nth(1).as_deref() {
        Some("openapi") => {
            print!("{}", airport_server::openapi::openapi_json());
            ExitCode::SUCCESS
        }
        Some("serve") => {
            eprintln!("serve is not implemented in the contract commit");
            ExitCode::FAILURE
        }
        _ => {
            eprintln!("usage: airport <serve|openapi>");
            ExitCode::FAILURE
        }
    }
}
