use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuMetrics {
    pub total_usage: f32,
    pub per_core: Vec<f32>,
    #[serde(default)]
    pub per_core_frequency_mhz: Vec<u64>,
    pub brand: String,
    pub frequency_mhz: u64,
    #[serde(default)]
    pub base_frequency_mhz: u64,
    pub physical_cores: usize,
    pub logical_cores: usize,
    pub temperature_c: Option<f32>,
    #[serde(default)]
    pub power_watts: Option<f32>,
    #[serde(default)]
    pub sensor_source: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoryMetrics {
    pub used_bytes: u64,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub cached_bytes: u64,
    pub usage_percent: f32,
    pub swap_used_bytes: u64,
    pub swap_total_bytes: u64,
    #[serde(default)]
    pub commit_total_bytes: u64,
    #[serde(default)]
    pub commit_limit_bytes: u64,
    #[serde(default)]
    pub paged_pool_bytes: u64,
    #[serde(default)]
    pub non_paged_pool_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuMetrics {
    pub name: String,
    pub vendor: String,
    pub usage_percent: Option<f32>,
    pub vram_used_bytes: u64,
    pub vram_total_bytes: u64,
    #[serde(default)]
    pub shared_used_bytes: u64,
    #[serde(default)]
    pub shared_total_bytes: u64,
    pub temperature_c: Option<f32>,
    pub power_watts: Option<f32>,
    #[serde(default)]
    pub power_limit_watts: Option<f32>,
    #[serde(default)]
    pub clock_mhz: Option<u32>,
    #[serde(default)]
    pub memory_clock_mhz: Option<u32>,
    #[serde(default)]
    pub fan_speed_percent: Option<u32>,
    #[serde(default)]
    pub engine_3d_percent: f32,
    #[serde(default)]
    pub engine_copy_percent: f32,
    #[serde(default)]
    pub engine_video_encode_percent: f32,
    #[serde(default)]
    pub engine_video_decode_percent: f32,
    #[serde(default)]
    pub driver_version: Option<String>,
    #[serde(default)]
    pub driver_date: Option<String>,
    #[serde(default)]
    pub pci_location: Option<String>,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskDriveInfo {
    pub name: String,
    pub mount_point: String,
    pub file_system: String,
    pub kind: String,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub bus_type: Option<String>,
    #[serde(default)]
    pub is_system_drive: bool,
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub used_bytes: u64,
    pub usage_percent: f32,
    #[serde(default)]
    pub active_percent: f32,
    #[serde(default)]
    pub avg_response_ms: f32,
    #[serde(default)]
    pub read_bytes_per_sec: u64,
    #[serde(default)]
    pub write_bytes_per_sec: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskMetrics {
    pub read_bytes_per_sec: u64,
    pub write_bytes_per_sec: u64,
    #[serde(default)]
    pub active_percent: f32,
    #[serde(default)]
    pub avg_response_ms: f32,
    pub drives: Vec<DiskDriveInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceInfo {
    pub name: String,
    pub ip_addresses: Vec<String>,
    pub mac_address: String,
    pub rx_bytes_per_sec: u64,
    pub tx_bytes_per_sec: u64,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkMetrics {
    pub rx_bytes_per_sec: u64,
    pub tx_bytes_per_sec: u64,
    pub total_rx_bytes: u64,
    pub total_tx_bytes: u64,
    pub primary_interface: String,
    pub interfaces: Vec<NetworkInterfaceInfo>,
    #[serde(default)]
    pub per_process_available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatteryMetrics {
    pub has_battery: bool,
    pub percent: Option<u8>,
    pub is_charging: bool,
    pub is_ac_plugged: bool,
    pub remaining_seconds: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemSummary {
    pub hostname: String,
    pub os_name: String,
    pub uptime_seconds: u64,
    pub process_count: usize,
    pub listening_ports_count: usize,
    pub active_profile: String,
    pub profile_managed_count: usize,
    pub profile_boosted_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessEntry {
    pub pid: u32,
    pub parent_pid: Option<u32>,
    pub name: String,
    pub group_key: String,
    pub subtitle: String,
    pub category: String,
    pub cpu_percent: f32,
    pub gpu_percent: f32,
    pub memory_bytes: u64,
    pub disk_read_bytes_per_sec: u64,
    pub disk_write_bytes_per_sec: u64,
    pub total_disk_read_bytes: u64,
    pub total_disk_write_bytes: u64,
    #[serde(default)]
    pub net_rx_bytes_per_sec: u64,
    #[serde(default)]
    pub net_tx_bytes_per_sec: u64,
    pub status: String,
    pub is_suspended: bool,
    pub is_efficiency_mode: bool,
    pub run_time_seconds: u64,
    pub exe_path: String,
    pub cmd_line: String,
    pub handle_count: Option<u32>,
    pub thread_count: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlameProcess {
    pub pid: u32,
    pub name: String,
    pub subtitle: String,
    pub category: String,
    pub cpu_percent: f32,
    pub gpu_percent: f32,
    pub memory_bytes: u64,
    pub disk_bytes_per_sec: u64,
    #[serde(default)]
    pub net_rx_bytes_per_sec: u64,
    #[serde(default)]
    pub net_tx_bytes_per_sec: u64,
    pub net_connections: u32,
    pub net_listening_ports: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPoint {
    pub timestamp_ms: i64,
    pub cpu_percent: f32,
    pub ram_percent: f32,
    #[serde(default)]
    pub ram_used_bytes: u64,
    pub gpu_percent: f32,
    pub disk_mb_per_sec: f32,
    #[serde(default)]
    pub disk_active_percent: f32,
    #[serde(default)]
    pub disk_read_bytes_per_sec: u64,
    #[serde(default)]
    pub disk_write_bytes_per_sec: u64,
    #[serde(default)]
    pub disk_avg_response_ms: f32,
    pub net_kb_per_sec: f32,
    #[serde(default)]
    pub net_rx_bytes_per_sec: u64,
    #[serde(default)]
    pub net_tx_bytes_per_sec: u64,
    #[serde(default)]
    pub gpu_engine_3d: f32,
    #[serde(default)]
    pub gpu_engine_copy: f32,
    #[serde(default)]
    pub gpu_engine_encode: f32,
    #[serde(default)]
    pub gpu_engine_decode: f32,
    pub is_spike: bool,
    pub spike_reason: Option<String>,
    pub unaccounted_cpu_percent: f32,
    pub top_cpu: Vec<BlameProcess>,
    pub top_ram: Vec<BlameProcess>,
    pub top_gpu: Vec<BlameProcess>,
    pub top_disk: Vec<BlameProcess>,
    pub top_net: Vec<BlameProcess>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamProcessChange {
    pub pid: u32,
    pub name: String,
    pub subtitle: String,
    pub category: String,
    /// "started" | "exited" | "grew" | "shrank" | "transient" | "unchanged"
    pub status: String,
    pub start_bytes: u64,
    pub end_bytes: u64,
    pub delta_bytes: i64,
    pub peak_bytes: u64,
    pub min_bytes: u64,
    pub first_seen_ms: i64,
    pub last_seen_ms: i64,
    pub samples: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamRangeDiff {
    pub start_ms: i64,
    pub end_ms: i64,
    pub sample_count: usize,
    pub start_used_bytes: u64,
    pub end_used_bytes: u64,
    pub delta_used_bytes: i64,
    pub peak_used_bytes: u64,
    pub min_used_bytes: u64,
    pub total_bytes: u64,
    pub start_percent: f32,
    pub end_percent: f32,
    pub started_count: usize,
    pub exited_count: usize,
    pub transient_count: usize,
    pub grew_count: usize,
    pub shrank_count: usize,
    pub started_total_bytes: u64,
    pub exited_total_bytes: u64,
    pub grew_total_bytes: u64,
    pub shrank_total_bytes: u64,
    pub changes: Vec<RamProcessChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetrySnapshot {
    pub timestamp_ms: i64,
    pub cpu: CpuMetrics,
    pub memory: MemoryMetrics,
    pub gpu: GpuMetrics,
    pub disk: DiskMetrics,
    pub network: NetworkMetrics,
    pub battery: BatteryMetrics,
    pub system: SystemSummary,
    pub processes: Vec<ProcessEntry>,
    pub latest_point: HistoryPoint,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConnectionEntry {
    pub protocol: String,
    pub local_addr: String,
    pub local_port: u16,
    pub remote_addr: String,
    pub remote_port: u16,
    pub state: String,
    pub pid: u32,
    pub process_name: String,
    pub process_subtitle: String,
    pub category: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupEntry {
    pub id: String,
    pub name: String,
    pub command: String,
    pub location: String,
    pub scope: String,
    pub enabled: bool,
    pub registry_subkey: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceEntry {
    pub name: String,
    pub display_name: String,
    pub status: String,
    pub pid: Option<u32>,
    #[serde(default)]
    pub start_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileLockEntry {
    pub pid: u32,
    pub app_name: String,
    pub service_short_name: String,
    pub app_type: String,
    pub process_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuCoreInfo {
    pub index: u32,
    pub core_id: u32,
    pub efficiency_class: u8,
    pub is_p_core: bool,
}

pub fn parse_u64_mask(raw: &str) -> Result<u64, String> {
    let trimmed = raw.trim();
    if let Some(hex) = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
    {
        u64::from_str_radix(hex, 16)
            .map_err(|_| format!("Ungültige Hex-Affinitätsmaske: {trimmed}"))
    } else {
        trimmed
            .parse::<u64>()
            .map_err(|_| format!("Ungültige Affinitätsmaske: {trimmed}"))
    }
}

mod serde_u64_as_str {
    use super::parse_u64_mask;
    use serde::{de, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(val: &u64, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&val.to_string())
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
        struct MaskVisitor;
        impl<'de> de::Visitor<'de> for MaskVisitor {
            type Value = u64;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("a 64-bit unsigned integer or decimal/hex string")
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<u64, E> {
                Ok(v)
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<u64, E> {
                u64::try_from(v).map_err(|_| E::custom("negative mask"))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<u64, E> {
                parse_u64_mask(v).map_err(E::custom)
            }
        }
        deserializer.deserialize_any(MaskVisitor)
    }
}

mod serde_opt_u64_as_str {
    use super::parse_u64_mask;
    use serde::{de, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(val: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error> {
        match val {
            Some(v) => serializer.serialize_some(&v.to_string()),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<u64>, D::Error> {
        struct OptMaskVisitor;
        impl<'de> de::Visitor<'de> for OptMaskVisitor {
            type Value = Option<u64>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("null, a 64-bit unsigned integer, or a decimal/hex string")
            }
            fn visit_none<E: de::Error>(self) -> Result<Option<u64>, E> {
                Ok(None)
            }
            fn visit_unit<E: de::Error>(self) -> Result<Option<u64>, E> {
                Ok(None)
            }
            fn visit_some<D2: Deserializer<'de>>(
                self,
                deserializer: D2,
            ) -> Result<Option<u64>, D2::Error> {
                super::serde_u64_as_str::deserialize(deserializer).map(Some)
            }
            fn visit_u64<E: de::Error>(self, v: u64) -> Result<Option<u64>, E> {
                Ok(Some(v))
            }
            fn visit_i64<E: de::Error>(self, v: i64) -> Result<Option<u64>, E> {
                u64::try_from(v)
                    .map(Some)
                    .map_err(|_| E::custom("negative mask"))
            }
            fn visit_str<E: de::Error>(self, v: &str) -> Result<Option<u64>, E> {
                if v.trim().is_empty() {
                    Ok(None)
                } else {
                    parse_u64_mask(v).map(Some).map_err(E::custom)
                }
            }
        }
        deserializer.deserialize_any(OptMaskVisitor)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessAffinityInfo {
    pub pid: u32,
    #[serde(with = "serde_u64_as_str")]
    pub process_mask: u64,
    #[serde(with = "serde_u64_as_str")]
    pub system_mask: u64,
    pub cores: Vec<CpuCoreInfo>,
    pub has_hybrid_cores: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessSecurityInfo {
    pub exe_path: String,
    pub sha256: String,
    pub file_size: u64,
    pub company_name: Option<String>,
    pub file_description: Option<String>,
    pub file_version: Option<String>,
    pub signed: bool,
    pub signature_status: String,
    pub virustotal_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessModuleEntry {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessThreadEntry {
    pub tid: u32,
    pub base_priority: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessModulesThreads {
    pub modules: Vec<ProcessModuleEntry>,
    pub threads: Vec<ProcessThreadEntry>,
    pub total_modules: usize,
    pub total_threads: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessEnvInfo {
    pub cwd: Option<String>,
    pub env_vars: Vec<(String, String)>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessRule {
    pub id: String,
    pub process_name: String,
    pub enabled: bool,
    pub priority: Option<String>,
    pub eco_mode: Option<bool>,
    #[serde(default, with = "serde_opt_u64_as_str")]
    pub affinity_mask: Option<u64>,
    pub alert_cpu_pct: Option<f32>,
    pub alert_ram_mb: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleAlertEvent {
    pub rule_id: String,
    pub process_name: String,
    pub pid: u32,
    pub message: String,
    pub timestamp: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartConfig {
    pub enabled: bool,
    /// "normal" | "maximized" | "minimized"
    pub mode: String,
    /// true when registered via Windows Task Scheduler with HighestAvailable (no UAC prompt at logon)
    #[serde(default)]
    pub elevated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminPreferenceResult {
    pub always_run_as_admin: bool,
    pub autostart: AutostartConfig,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn affinity_masks_roundtrip_full_64bit_without_precision_loss() {
        let info = ProcessAffinityInfo {
            pid: 123,
            process_mask: u64::MAX,
            system_mask: 0xFFFF_FFFF_FFFF_FFFF,
            cores: Vec::new(),
            has_hybrid_cores: false,
        };
        let json = serde_json::to_string(&info).expect("serialize");
        assert!(json.contains("\"18446744073709551615\""));
        let decoded: ProcessAffinityInfo = serde_json::from_str(&json).expect("deserialize");
        assert_eq!(decoded.process_mask, u64::MAX);
        assert_eq!(decoded.system_mask, u64::MAX);

        // Also accepts hex strings and legacy numeric values
        assert_eq!(parse_u64_mask("0xFFFFFFFFFFFFFFFF").unwrap(), u64::MAX);
        assert_eq!(parse_u64_mask("255").unwrap(), 255);
        let legacy_rule: ProcessRule = serde_json::from_str(
            r#"{"id":"1","processName":"a.exe","enabled":true,"affinityMask":15}"#,
        )
        .expect("legacy numeric mask");
        assert_eq!(legacy_rule.affinity_mask, Some(15));
    }
}
