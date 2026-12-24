//! How long a device thread has been inside one call to the audio system. The heartbeat reports
//! the longest, so the cli ends a process whose audio system stopped answering even when no
//! request of its own is waiting.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

fn origin() -> Instant {
    static ORIGIN: OnceLock<Instant> = OnceLock::new();
    *ORIGIN.get_or_init(Instant::now)
}

/// Milliseconds since the origin, plus one, so that 0 can mean idle.
fn now() -> u64 {
    origin().elapsed().as_millis() as u64 + 1
}

/// One thread's current step: when it began, 0 while the thread waits for work.
#[derive(Clone, Default)]
pub struct Busy(Arc<AtomicU64>);

impl Busy {
    pub fn during<T>(&self, step: impl FnOnce() -> T) -> T {
        self.0.store(now(), Ordering::Relaxed);
        let result = step();
        self.0.store(0, Ordering::Relaxed);
        result
    }

    pub fn stalled_ms(&self) -> u32 {
        match self.0.load(Ordering::Relaxed) {
            0 => 0,
            since => now().saturating_sub(since).min(u64::from(u32::MAX)) as u32,
        }
    }
}

#[derive(Clone, Default)]
pub struct Watchdog {
    threads: Vec<Busy>,
}

impl Watchdog {
    /// A new thread to watch.
    pub fn watch(&mut self) -> Busy {
        let busy = Busy::default();
        self.threads.push(busy.clone());
        busy
    }

    /// The longest any watched thread has been inside its current step.
    pub fn stalled_ms(&self) -> u32 {
        self.threads.iter().map(Busy::stalled_ms).max().unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::Watchdog;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn an_idle_thread_has_not_stalled() {
        let mut watchdog = Watchdog::default();
        let busy = watchdog.watch();
        busy.during(|| {});
        assert_eq!(watchdog.stalled_ms(), 0);
    }

    #[test]
    fn a_step_in_progress_counts_how_long_it_has_run() {
        let mut watchdog = Watchdog::default();
        let busy = watchdog.watch();
        let report = watchdog.clone();
        busy.during(|| {
            thread::sleep(Duration::from_millis(30));
            assert!(report.stalled_ms() >= 25);
        });
    }
}
