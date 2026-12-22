//! Lesender JSON-Zeilenmonitor. Kein Testmodus, keine Schreibbefehle.
use serde_json::json;
use xn300_usb::*;
fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let cycles = args.next().unwrap_or_else(|| "1".into()).parse::<usize>()?;
    let location = args.next();
    let point = match (args.next(), args.next()) {
        (Some(slot), Some(ch)) => Some((slot.parse::<usize>()?, ch.parse::<usize>()?)),
        (None, None) => None,
        _ => return Err("Steckplatz und Kanal zusammen angeben".into()),
    };
    let mut devices = discover()?;
    if let Some(name) = location {
        devices.retain(|d| d.location() == name)
    }
    if devices.is_empty() {
        return Err("Kein Eaton XN300 gefunden".into());
    }
    let mut failed = false;
    for device in devices {
        let metrics = Metrics::default();
        let run = || -> Result<()> {
            let mut rack = Rack::with_metrics(device.open()?, metrics.clone())?;
            for i in 0..cycles.max(1) {
                if i > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(250));
                    rack.refresh()?;
                }
                let sample = point.map(|(slot, channel)| match rack.read(slot, channel) {
                    Ok(value) => json!({"slot":slot,"channel":channel,"value":value}),
                    Err(error) => json!({"slot":slot,"channel":channel,"error":error}),
                });
                println!(
                    "{}",
                    json!({"schema":1,"cycle":i+1,"location":device.location(),"rack":rack.snapshot(),
                    "sample":sample,"timings":metrics.snapshot()})
                );
            }
            Ok(())
        };
        if let Err(e) = run() {
            failed = true;
            println!(
                "{}",
                json!({"schema":1,"location":device.location(),"error":e.to_string(),"timings":metrics.snapshot()})
            );
        }
    }
    if failed {
        return Err("Rackabfrage fehlgeschlagen".into());
    }
    Ok(())
}
