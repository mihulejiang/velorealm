# VeloRealm

English · [中文](README.md)

Ride your favorite outdoor routes indoors. VeloRealm drives a Bluetooth FTMS smart trainer with the real elevation profile of a route on 3D terrain, runs structured ERG workouts, and keeps every ride on your own computer. It is part of the Velo suite alongside [VeloTrace](https://github.com/mihulejiang/velotrace) and VeloCut.

> Status: pre-release. The author has verified it on their own trainer (confirmed 2026-12-14); other brands and firmware have not been tested one by one. If something misbehaves, please report it with the device log.

## First ride

Use the route name to choose a route or import a file. Pick a workout under Training, or ride freely. Connect a trainer under Devices and pedal to start. Without hardware, choose Try simulation. Power stays at 0 W until you press ↑ or choose Start simulation for 200 W.

Press Space to pause or resume and L to mark a lap. The ride saves at the finish unless your workout needs more time. You can also end and save from the bottom bar. Done clears the current workout selection. Ride again keeps it.

Rides that use simulated power are marked for local review and export. They are excluded from personal bests, ghost pacing, training totals, plan completion, FTP estimates, AI summaries and direct uploads. Older rides with no power source information keep their previous status.

## Features

- **Devices**: FTMS trainers (grade simulation, ERG target power, fixed resistance, Spindown calibration), Bluetooth HR monitors, standalone power meters and cadence/speed sensors, all with automatic reconnect. No trainer? A keyboard-simulated one lets you try the whole flow.
- **Routes**: MapLibre 3D terrain with satellite, terrain, and dark basemaps; three built-in Beijing routes; import your own GPX / TCX / FIT; reverse a route, ride loops for several laps, cache a route for offline use.
- **Training**: a workout library with block and text editors and ZWO / ERG / MRC import, a weekly plan, FTP tests, and in-ride controls for intensity, extending, or skipping a step.
- **Analysis**: NP / IF / TSS, full power curve, aerobic decoupling, W′bal, HR zones, per-step compliance, PB ghost and W/kg pacer.
- **Your data**: FIT (with workout steps and laps) and TCX export, one-click upload to intervals.icu with your personal API key, a full JSON backup, and crash recovery. Strava and Garmin Connect still need a manual FIT upload.
- **Language and units**: English or Chinese, metric or imperial, both under Settings.

## Run it

**Web** (desktop Chrome or Edge; Safari and iOS have no Web Bluetooth):

```bash
python3 tools/serve.py
```

Then open http://127.0.0.1:8765/app/.

**Desktop** (Electron; macOS 14+ on Apple silicon, Windows x64): download an installer from [Releases](https://github.com/mihulejiang/velorealm/releases), or see [desktop/README.md](desktop/README.md) (Chinese) to build it.

## Limits

- Standard Bluetooth FTMS only: trainers that speak only a vendor protocol or ANT+ FE-C will not connect. Virtual shifting is not implemented.
- Phones and tablets are not supported.
- The macOS build is ad-hoc signed and not notarized; allow it under System Settings → Privacy & Security on first launch. The Windows build is unsigned.
- Maps and terrain load online (Esri imagery and basemaps, AWS Terrarium terrain tiles) unless a route has been cached.

## Data and third parties

Route geometry comes from BRouter on © OpenStreetMap contributors (ODbL) data; attribution is in each route's `source.json`. Frontend dependencies: MapLibre GL JS (BSD-3-Clause), Inter (OFL), icon paths from Lucide (ISC).

## License

Not chosen yet.
