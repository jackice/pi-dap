use std::thread;
use std::time::Duration;

fn compute(a: i64, b: i64) -> i64 {
    let total = a + b;
    total
}

fn main() {
    println!("READY {}", std::process::id());
    loop {
        let value = compute(2, 3);
        println!("tick {}", value);
        thread::sleep(Duration::from_millis(50));
    }
}
