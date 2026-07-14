# VelociDrone OZR-5X extraction notes

This is a read-only extraction from Justin's local VelociDrone 1.17 installation. The machine-readable values are in `ozr-5x.json`. Values ending in `Raw` preserve database naming and numeric representation; `normalized` contains only straightforward unit conversions.

## Default component chain

| Part | Database component | Default |
|---|---:|---|
| Model | 122 | OZR-5X (`OZR-5XPhoton`) |
| Frame physics | 501 | shared `5inch`, `Ultra Low` physics |
| Motor | 301 | EMAX MT2204, numeric KV 2500 |
| ESC | 201 | SimonK 12A model, 50 A internal current limit |
| Prop | 405 | Gemfan 5045, three blades |
| Battery | 104 | CNHL 1300 mAh, numeric fields describe 4S |
| Model defaults | 701 | prop 405, battery 104, profile 1, options 5 |

## High-confidence physical values

- Prop: 5 × 4.5 inch tri-blade (127 mm diameter, 114.3 mm nominal pitch).
- Motor: 2500 KV; 41.42 mΩ winding resistance; 0.7 A no-load current; 85% efficiency parameter; 50 A model limit; 25 g each.
- Battery: 4 cells in series; 14.8 V nominal and 16.8 V full; 1.3 Ah; 3 mΩ per cell; 176 g. A simple series sum gives 12 mΩ before connectors/wiring.
- Known motor-plus-battery mass is 276 g. The database does **not** expose a trustworthy all-up mass in kilograms; `quad_weight=100` is a tuning percentage/default, not evidence of a 100 g craft.

## Important findings and cautions

1. **The battery label is wrong or stale.** It says `6s 1300ma 100C`, while every numeric field says 4S/14.8 V. The 1500 and 1800 alternatives have the same mismatch. For a physics port, the internally consistent numeric values should win unless runtime observation proves the application silently rewrites them.
2. **The motor label and KV disagree.** The label says `MT2204-2300`, but both KV fields are 2500. Again, the duplicated numeric value is the stronger runtime candidate.
3. **Battery emulation has two levels.** The battery component says `FlEqEmulateBattery=yes`, but the OZR model default says `battery_emulation=FALSE`. This likely means the component is capable of battery simulation while the stock model preset disables it. It needs a short runtime voltage observation before we decide which state to reproduce for the comparison flight.
4. **Several values are engine coefficients, not SI constants.** `TorqueFactor`, `dragCoef`, `frameLiftCoef`, `expoDrag`, `InFlowTC`, `MSRGain`, deformation thresholds, and the multiple MoI fields should initially be preserved verbatim. Their names do not prove their scale or integration-time convention.
5. **There are three competing inertia records.** Frame 501 contains scalar `bf_model_moi=0.003`, vector `vd_model_moi=[0.004,0.004,0.004]`, and vector `moi=[0.00175,0.00175,0.00175]`, plus battery and motor inertias. We do not yet know which branch `physics=Ultra Low` selects.
6. **The prop definition is richer than a simple thrust coefficient.** It contains lift limits, parasitic and induced-drag terms, lift-curve slope, chord dimensions, inflow time constants, deformation thresholds, and three external blade-profile files. Those files/functions are likely where much of the characteristic high-speed and prop-unloading behavior lives.
7. **The stock profile is old MultiWii/Baseflight-style data.** Its JSON advertises configurator 1.9.0/API 1.20.0 and uses arrays rather than modern Betaflight CLI terms. Our real Betaflight SITL should remain the controller for the port; importing these PID numbers directly would defeat the comparison unless VelociDrone is explicitly flown with this controller profile.

## Extraction boundary

This pass extracts model/component configuration, not proprietary code or art. It does not yet establish runtime semantics for the internal coefficients, total craft mass/arm geometry, motor locations, actual selected user rates, or the contents of `pcl1.dat`–`pcl3.dat` and the ESC throttle-profile files. Those are the next model-reconstruction targets, but they should be validated individually instead of guessed from their names.
