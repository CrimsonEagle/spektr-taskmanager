use crate::models::{RamProcessChange, RamRangeDiff, TelemetrySnapshot};
use std::collections::{HashMap, VecDeque};

const MAX_RAM_HISTORY_TICKS: usize = 900;
const MIN_CHANGED_DELTA_BYTES: i64 = 512 * 1024; // 512 KB threshold for running processes
const MIN_SPIKE_BUMP_BYTES: u64 = 4 * 1024 * 1024; // 4 MB mid-window spike threshold
const MAX_DIFF_ITEMS: usize = 200;

#[derive(Debug, Clone)]
struct ProcMeta {
    name: String,
    subtitle: String,
    category: String,
    last_tick_seq: u64,
}

#[derive(Debug, Clone)]
struct RamTick {
    seq: u64,
    timestamp_ms: i64,
    used_bytes: u64,
    total_bytes: u64,
    usage_percent: f32,
    /// Compact tuple of (pid, start_time, memory_bytes) for every active process in this tick.
    procs: Vec<(u32, u64, u64)>,
}

/// Ring buffer of per-process RAM usage across all Windows processes (not just top-30),
/// enabling exact lifecycle & memory delta diffs over any user-selected time range.
pub struct RamHistoryStore {
    seq: u64,
    ticks: VecDeque<RamTick>,
    meta: HashMap<(u32, u64), ProcMeta>,
}

impl RamHistoryStore {
    pub fn new() -> Self {
        Self {
            seq: 0,
            ticks: VecDeque::with_capacity(MAX_RAM_HISTORY_TICKS + 1),
            meta: HashMap::with_capacity(512),
        }
    }

    pub fn record_snapshot(
        &mut self,
        snap: &TelemetrySnapshot,
        pid_start_times: &HashMap<u32, u64>,
    ) {
        self.seq = self.seq.wrapping_add(1);
        let seq = self.seq;

        let mut procs = Vec::with_capacity(snap.processes.len());
        for p in &snap.processes {
            let start_time = pid_start_times.get(&p.pid).copied().unwrap_or(0);
            let key = (p.pid, start_time);
            match self.meta.get_mut(&key) {
                Some(existing) => {
                    existing.last_tick_seq = seq;
                    if existing.subtitle.is_empty() && !p.subtitle.is_empty() {
                        existing.subtitle = p.subtitle.clone();
                    }
                }
                None => {
                    self.meta.insert(
                        key,
                        ProcMeta {
                            name: p.name.clone(),
                            subtitle: p.subtitle.clone(),
                            category: p.category.clone(),
                            last_tick_seq: seq,
                        },
                    );
                }
            }
            procs.push((p.pid, start_time, p.memory_bytes));
        }

        if self.ticks.len() >= MAX_RAM_HISTORY_TICKS {
            self.ticks.pop_front();
        }
        self.ticks.push_back(RamTick {
            seq,
            timestamp_ms: snap.timestamp_ms,
            used_bytes: snap.memory.used_bytes,
            total_bytes: snap.memory.total_bytes,
            usage_percent: snap.memory.usage_percent,
            procs,
        });

        // Periodically prune interned metadata for processes no longer present in the ring buffer.
        if seq.is_multiple_of(60) {
            if let Some(oldest) = self.ticks.front() {
                let oldest_seq = oldest.seq;
                self.meta.retain(|_, m| m.last_tick_seq >= oldest_seq);
            }
        }
    }

    pub fn compute_diff(&self, start_ms: i64, end_ms: i64) -> Option<RamRangeDiff> {
        let (lo, hi) = if start_ms <= end_ms {
            (start_ms, end_ms)
        } else {
            (end_ms, start_ms)
        };

        let matching: Vec<&RamTick> = self
            .ticks
            .iter()
            .filter(|t| t.timestamp_ms >= lo && t.timestamp_ms <= hi)
            .collect();

        if matching.len() < 2 {
            return None;
        }

        let first = matching[0];
        let last = matching[matching.len() - 1];

        let mut peak_used_bytes = first.used_bytes;
        let mut min_used_bytes = first.used_bytes;
        for t in &matching {
            if t.used_bytes > peak_used_bytes {
                peak_used_bytes = t.used_bytes;
            }
            if t.used_bytes < min_used_bytes {
                min_used_bytes = t.used_bytes;
            }
        }

        let start_used_bytes = first.used_bytes;
        let end_used_bytes = last.used_bytes;
        let delta_used_bytes = (end_used_bytes as i128 - start_used_bytes as i128)
            .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
        let total_bytes = last.total_bytes.max(first.total_bytes);

        struct Acc {
            in_start: bool,
            in_end: bool,
            start_bytes: u64,
            end_bytes: u64,
            peak_bytes: u64,
            min_bytes: u64,
            first_seen_ms: i64,
            last_seen_ms: i64,
            samples: usize,
        }

        let mut acc_map: HashMap<(u32, u64), Acc> = HashMap::with_capacity(first.procs.len() + 64);

        for (idx, tick) in matching.iter().enumerate() {
            let is_first = idx == 0;
            let is_last = idx == matching.len() - 1;
            for &(pid, start_time, mem) in &tick.procs {
                let key = (pid, start_time);
                match acc_map.get_mut(&key) {
                    Some(acc) => {
                        if is_last {
                            acc.in_end = true;
                            acc.end_bytes = mem;
                        }
                        if mem > acc.peak_bytes {
                            acc.peak_bytes = mem;
                        }
                        if mem < acc.min_bytes {
                            acc.min_bytes = mem;
                        }
                        acc.last_seen_ms = tick.timestamp_ms;
                        acc.samples += 1;
                    }
                    None => {
                        acc_map.insert(
                            key,
                            Acc {
                                in_start: is_first,
                                in_end: is_last,
                                start_bytes: if is_first { mem } else { 0 },
                                end_bytes: if is_last { mem } else { 0 },
                                peak_bytes: mem,
                                min_bytes: mem,
                                first_seen_ms: tick.timestamp_ms,
                                last_seen_ms: tick.timestamp_ms,
                                samples: 1,
                            },
                        );
                    }
                }
            }
        }

        let mut started_count = 0usize;
        let mut exited_count = 0usize;
        let mut transient_count = 0usize;
        let mut grew_count = 0usize;
        let mut shrank_count = 0usize;
        let mut started_total_bytes = 0u64;
        let mut exited_total_bytes = 0u64;
        let mut grew_total_bytes = 0u64;
        let mut shrank_total_bytes = 0u64;

        let mut changes: Vec<(u64, RamProcessChange)> = Vec::new();

        for (key, acc) in acc_map {
            let (pid, _) = key;
            let (status, delta_bytes, impact_score, include) = if !acc.in_start && acc.in_end {
                let delta = acc.end_bytes.min(i64::MAX as u64) as i64;
                started_count += 1;
                started_total_bytes = started_total_bytes.saturating_add(acc.end_bytes);
                ("started", delta, acc.end_bytes.max(acc.peak_bytes), true)
            } else if acc.in_start && !acc.in_end {
                let delta = -(acc.start_bytes.min(i64::MAX as u64) as i64);
                exited_count += 1;
                exited_total_bytes = exited_total_bytes.saturating_add(acc.start_bytes);
                ("exited", delta, acc.start_bytes.max(acc.peak_bytes), true)
            } else if !acc.in_start && !acc.in_end {
                transient_count += 1;
                ("transient", 0i64, acc.peak_bytes, true)
            } else {
                let delta = (acc.end_bytes as i128 - acc.start_bytes as i128)
                    .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
                let spike_bump = acc
                    .peak_bytes
                    .saturating_sub(acc.start_bytes.max(acc.end_bytes));
                if delta >= MIN_CHANGED_DELTA_BYTES {
                    let abs_d = delta as u64;
                    grew_count += 1;
                    grew_total_bytes = grew_total_bytes.saturating_add(abs_d);
                    ("grew", delta, abs_d.max(spike_bump), true)
                } else if delta <= -MIN_CHANGED_DELTA_BYTES {
                    let abs_d = delta.unsigned_abs();
                    shrank_count += 1;
                    shrank_total_bytes = shrank_total_bytes.saturating_add(abs_d);
                    ("shrank", delta, abs_d.max(spike_bump), true)
                } else if spike_bump >= MIN_SPIKE_BUMP_BYTES {
                    ("unchanged", delta, spike_bump, true)
                } else {
                    ("unchanged", delta, 0, false)
                }
            };

            if !include {
                continue;
            }

            let meta = self.meta.get(&key);
            let name = meta
                .map(|m| m.name.clone())
                .unwrap_or_else(|| format!("PID {}", pid));
            let subtitle = meta.map(|m| m.subtitle.clone()).unwrap_or_default();
            let category = meta
                .map(|m| m.category.clone())
                .unwrap_or_else(|| "background".to_string());

            changes.push((
                impact_score,
                RamProcessChange {
                    pid,
                    name,
                    subtitle,
                    category,
                    status: status.to_string(),
                    start_bytes: acc.start_bytes,
                    end_bytes: acc.end_bytes,
                    delta_bytes,
                    peak_bytes: acc.peak_bytes,
                    min_bytes: acc.min_bytes,
                    first_seen_ms: acc.first_seen_ms,
                    last_seen_ms: acc.last_seen_ms,
                    samples: acc.samples,
                },
            ));
        }

        changes.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.1.peak_bytes.cmp(&a.1.peak_bytes))
                .then_with(|| a.1.name.cmp(&b.1.name))
        });

        let changes = changes
            .into_iter()
            .take(MAX_DIFF_ITEMS)
            .map(|(_, item)| item)
            .collect();

        Some(RamRangeDiff {
            start_ms: first.timestamp_ms,
            end_ms: last.timestamp_ms,
            sample_count: matching.len(),
            start_used_bytes,
            end_used_bytes,
            delta_used_bytes,
            peak_used_bytes,
            min_used_bytes,
            total_bytes,
            start_percent: first.usage_percent,
            end_percent: last.usage_percent,
            started_count,
            exited_count,
            transient_count,
            grew_count,
            shrank_count,
            started_total_bytes,
            exited_total_bytes,
            grew_total_bytes,
            shrank_total_bytes,
            changes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        BatteryMetrics, CpuMetrics, DiskMetrics, GpuMetrics, HistoryPoint, MemoryMetrics,
        NetworkMetrics, ProcessEntry, SystemSummary,
    };

    fn make_proc(pid: u32, name: &str, mem_mb: u64) -> ProcessEntry {
        ProcessEntry {
            pid,
            parent_pid: None,
            name: name.to_string(),
            group_key: name.to_string(),
            subtitle: String::new(),
            category: "app".to_string(),
            cpu_percent: 0.0,
            gpu_percent: 0.0,
            memory_bytes: mem_mb * 1024 * 1024,
            disk_read_bytes_per_sec: 0,
            disk_write_bytes_per_sec: 0,
            total_disk_read_bytes: 0,
            total_disk_write_bytes: 0,
            net_rx_bytes_per_sec: 0,
            net_tx_bytes_per_sec: 0,
            status: "Run".to_string(),
            is_suspended: false,
            is_efficiency_mode: false,
            run_time_seconds: 10,
            exe_path: String::new(),
            cmd_line: String::new(),
            handle_count: None,
            thread_count: None,
        }
    }

    fn make_snap(ts: i64, used_mb: u64, procs: Vec<ProcessEntry>) -> TelemetrySnapshot {
        let total = 32 * 1024 * 1024 * 1024u64;
        let used = used_mb * 1024 * 1024;
        let pct = (used as f64 / total as f64 * 100.0) as f32;
        TelemetrySnapshot {
            timestamp_ms: ts,
            cpu: CpuMetrics {
                total_usage: 0.0,
                per_core: vec![],
                per_core_frequency_mhz: vec![],
                brand: String::new(),
                frequency_mhz: 0,
                base_frequency_mhz: 0,
                physical_cores: 1,
                logical_cores: 1,
                temperature_c: None,
                power_watts: None,
                sensor_source: None,
            },
            memory: MemoryMetrics {
                used_bytes: used,
                total_bytes: total,
                available_bytes: total - used,
                cached_bytes: 0,
                usage_percent: pct,
                swap_used_bytes: 0,
                swap_total_bytes: 0,
                commit_total_bytes: 0,
                commit_limit_bytes: 0,
                paged_pool_bytes: 0,
                non_paged_pool_bytes: 0,
            },
            gpu: GpuMetrics {
                name: String::new(),
                vendor: String::new(),
                usage_percent: None,
                vram_used_bytes: 0,
                vram_total_bytes: 0,
                shared_used_bytes: 0,
                shared_total_bytes: 0,
                temperature_c: None,
                power_watts: None,
                power_limit_watts: None,
                clock_mhz: None,
                memory_clock_mhz: None,
                fan_speed_percent: None,
                engine_3d_percent: 0.0,
                engine_copy_percent: 0.0,
                engine_video_encode_percent: 0.0,
                engine_video_decode_percent: 0.0,
                driver_version: None,
                driver_date: None,
                pci_location: None,
                available: false,
            },
            disk: DiskMetrics {
                read_bytes_per_sec: 0,
                write_bytes_per_sec: 0,
                active_percent: 0.0,
                avg_response_ms: 0.0,
                drives: vec![],
            },
            network: NetworkMetrics {
                rx_bytes_per_sec: 0,
                tx_bytes_per_sec: 0,
                total_rx_bytes: 0,
                total_tx_bytes: 0,
                primary_interface: String::new(),
                interfaces: vec![],
                per_process_available: false,
            },
            battery: BatteryMetrics {
                has_battery: false,
                percent: None,
                is_charging: false,
                is_ac_plugged: true,
                remaining_seconds: None,
            },
            system: SystemSummary {
                hostname: String::new(),
                os_name: String::new(),
                uptime_seconds: 0,
                process_count: procs.len(),
                listening_ports_count: 0,
                active_profile: "normal".to_string(),
                profile_managed_count: 0,
                profile_boosted_count: 0,
            },
            processes: procs,
            latest_point: HistoryPoint {
                timestamp_ms: ts,
                cpu_percent: 0.0,
                ram_percent: pct,
                ram_used_bytes: used,
                gpu_percent: 0.0,
                disk_mb_per_sec: 0.0,
                disk_active_percent: 0.0,
                disk_read_bytes_per_sec: 0,
                disk_write_bytes_per_sec: 0,
                disk_avg_response_ms: 0.0,
                net_kb_per_sec: 0.0,
                net_rx_bytes_per_sec: 0,
                net_tx_bytes_per_sec: 0,
                gpu_engine_3d: 0.0,
                gpu_engine_copy: 0.0,
                gpu_engine_encode: 0.0,
                gpu_engine_decode: 0.0,
                is_spike: false,
                spike_reason: None,
                unaccounted_cpu_percent: 0.0,
                top_cpu: vec![],
                top_ram: vec![],
                top_gpu: vec![],
                top_disk: vec![],
                top_net: vec![],
            },
        }
    }

    #[test]
    fn detects_started_exited_grew_shrank_transient_and_pid_reuse() {
        let mut store = RamHistoryStore::new();
        let mb = 1024 * 1024u64;

        // Tick 1: chrome (500MB), old_app (300MB), stable (100MB), shrinking (400MB)
        let s1 = make_snap(
            1000,
            1300,
            vec![
                make_proc(10, "chrome.exe", 500),
                make_proc(20, "old_app.exe", 300),
                make_proc(30, "stable.exe", 100),
                make_proc(40, "shrinking.exe", 400),
            ],
        );
        let starts1 = HashMap::from([(10, 100), (20, 100), (30, 100), (40, 100)]);
        store.record_snapshot(&s1, &starts1);

        // Tick 2: transient compiler appears (600MB), old_app gone
        let s2 = make_snap(
            2000,
            1700,
            vec![
                make_proc(10, "chrome.exe", 700),
                make_proc(30, "stable.exe", 100),
                make_proc(40, "shrinking.exe", 300),
                make_proc(50, "rustc.exe", 600),
            ],
        );
        let starts2 = HashMap::from([(10, 100), (30, 100), (40, 100), (50, 200)]);
        store.record_snapshot(&s2, &starts2);

        // Tick 3: rustc exited (transient), PID 20 reused by new_app (250MB), chrome grew to 900MB, shrinking dropped to 200MB
        let s3 = make_snap(
            3000,
            1450,
            vec![
                make_proc(10, "chrome.exe", 900),
                make_proc(20, "new_app.exe", 250),
                make_proc(30, "stable.exe", 100),
                make_proc(40, "shrinking.exe", 200),
            ],
        );
        let starts3 = HashMap::from([(10, 100), (20, 300), (30, 100), (40, 100)]);
        store.record_snapshot(&s3, &starts3);

        let diff = store.compute_diff(1000, 3000).expect("diff");
        assert_eq!(diff.sample_count, 3);
        assert_eq!(diff.start_used_bytes, 1300 * mb);
        assert_eq!(diff.end_used_bytes, 1450 * mb);
        assert_eq!(diff.delta_used_bytes, 150 * mb as i64);
        assert_eq!(diff.peak_used_bytes, 1700 * mb);
        assert_eq!(diff.started_count, 1);
        assert_eq!(diff.exited_count, 1);
        assert_eq!(diff.transient_count, 1);
        assert_eq!(diff.grew_count, 1);
        assert_eq!(diff.shrank_count, 1);

        // stable.exe (0 delta) should be omitted
        assert!(!diff.changes.iter().any(|c| c.name == "stable.exe"));

        // Verify PID 20 was cleanly separated into exited old_app.exe and started new_app.exe
        let old_app = diff
            .changes
            .iter()
            .find(|c| c.name == "old_app.exe")
            .unwrap();
        assert_eq!(old_app.status, "exited");
        assert_eq!(old_app.delta_bytes, -(300 * mb as i64));

        let new_app = diff
            .changes
            .iter()
            .find(|c| c.name == "new_app.exe")
            .unwrap();
        assert_eq!(new_app.status, "started");
        assert_eq!(new_app.delta_bytes, 250 * mb as i64);

        let rustc = diff.changes.iter().find(|c| c.name == "rustc.exe").unwrap();
        assert_eq!(rustc.status, "transient");
        assert_eq!(rustc.peak_bytes, 600 * mb);

        let chrome = diff
            .changes
            .iter()
            .find(|c| c.name == "chrome.exe")
            .unwrap();
        assert_eq!(chrome.status, "grew");
        assert_eq!(chrome.delta_bytes, 400 * mb as i64);

        let shrinking = diff
            .changes
            .iter()
            .find(|c| c.name == "shrinking.exe")
            .unwrap();
        assert_eq!(shrinking.status, "shrank");
        assert_eq!(shrinking.delta_bytes, -(200 * mb as i64));
    }
}
