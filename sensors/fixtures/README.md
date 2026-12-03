# Fixtures for the root helpers' tests

Captured read-only on the HPE ProLiant ML350 Gen9 (iLO 4 2.82, 4 x Tesla V100-PCIE-32GB) on 2026-11-24, with
nothing changed on the machine:

| File | Command |
|---|---|
| `nvidia-smi-thermal-query.csv` | `nvidia-smi --query-gpu=<moonpie-thermal QUERY_FIELDS> --format=csv,noheader,nounits` (idle cards) |
| `nvidia-smi-performance.txt` | `nvidia-smi -q -d PERFORMANCE` (note the SW thermal slowdown counters) |
| `nvidia-smi-temperature.txt` | `nvidia-smi -q -d TEMPERATURE` (slowdown 87 °C, max operating 83 °C) |
| `ipmitool-sdr-fan.txt` | `ipmitool sdr type Fan` (8 fans, "Fully Redundant") |
| `ipmitool-sdr-temperature.txt` | `ipmitool sdr type Temperature` (PCI 1-9 "Disabled": iLO cannot see the GPUs) |
| `ilorest-get-bios-thermalconfig.txt` | `ilorest get ThermalConfig --select Bios.` (HPE ilorest 4.2 over CHIF) |
| `ilorest-pending.txt` | `ilorest pending` |
| `ilorest-rawget-bios.txt`, `ilorest-rawget-bios-settings.txt` | `ilorest rawget /redfish/v1/systems/1/bios/` and `.../bios/settings/`, trimmed to the thermal and power fields (no serial numbers, addresses or names) |
| `ilorest-rawget-thermal.txt` | `ilorest rawget /redfish/v1/Chassis/1/Thermal/`, trimmed to five temperatures (all eight fans kept) |
| `moonpie-sensors.json` | `/run/moonpie-sensors/sensors.json` written by the running moonpie-sensors 1.0 |

Synthetic variants (a hot, throttling card; a failed fan; a pending BIOS change) are built inside the tests from
these files and are marked as such there.
