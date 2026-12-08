//! `edu`: retired `edu lesson` command stub. Standard output only; nothing on standard error.
use std::io::Write;

fn main() {
    let args: Vec<String> = std::env::args_os()
        .skip(1)
        .map(|a| a.into_string().unwrap_or_default())
        .collect();
    let out = if args.as_slice() == ["--version"] {
        edu::Outcome {
            stdout: format!("{} {}\n", env!("CARGO_PKG_NAME"), env!("CARGO_PKG_VERSION")),
            code: 0,
        }
    } else {
        edu::run(&args)
    };
    let mut stdout = std::io::stdout();
    if stdout.write_all(out.stdout.as_bytes()).is_err() || stdout.flush().is_err() {
        std::process::exit(2);
    }
    std::process::exit(out.code);
}
