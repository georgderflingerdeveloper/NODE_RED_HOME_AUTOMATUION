//! Linux-Transport. Nur die bestätigte Eaton-USB-Familie öffnen.
#![forbid(unsafe_code)]
use serialport::{ClearBuffer, SerialPort, TTYPort};
use std::{
    fs,
    io::{Read, Write},
    os::fd::AsRawFd,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
pub use xn300::*;
fn io(e: impl std::fmt::Display) -> Error {
    Error::Transport(e.to_string())
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Device {
    path: PathBuf,
    usb: PathBuf,
    number: String,
}
impl Device {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn location(&self) -> &str {
        self.usb
            .file_name()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
    }
    fn inspect(name: &str) -> Option<Self> {
        let suffix = name
            .strip_prefix("ttyACM")
            .or_else(|| name.strip_prefix("ttyUSB"))?;
        if suffix.is_empty() || !suffix.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let sys = fs::canonicalize(Path::new("/sys/class/tty").join(name)).ok()?;
        let usb = sys.ancestors().find(|p| p.join("idVendor").is_file())?;
        if fs::read_to_string(usb.join("idVendor")).ok()?.trim() != "188a"
            || fs::read_to_string(usb.join("idProduct")).ok()?.trim() != "3100"
        {
            return None;
        }
        Some(Self {
            path: Path::new("/dev").join(name),
            usb: usb.to_owned(),
            number: fs::read_to_string(usb.join("devnum")).ok()?,
        })
    }
    pub fn open(&self) -> Result<Usb> {
        if !discover()?.contains(self) {
            return Err(Error::Changed);
        }
        let mut port = serialport::new(self.path.to_string_lossy(), 38400)
            .exclusive(true)
            .dtr_on_open(false)
            .timeout(Duration::from_millis(400))
            .open_native()
            .map_err(io)?;
        let dev = fs::metadata(format!("/proc/self/fd/{}", port.as_raw_fd())).map_err(io)?;
        use std::os::unix::fs::MetadataExt;
        if dev.rdev() != fs::metadata(&self.path).map_err(io)?.rdev() || !discover()?.contains(self)
        {
            return Err(Error::Changed);
        }
        port.write_request_to_send(true).map_err(io)?;
        port.clear(ClearBuffer::Input).map_err(io)?;
        Ok(Usb { port, last: None })
    }
    pub fn connect(&self) -> Result<Rack<Usb>> {
        Rack::connect(self.open()?)
    }
}
pub fn discover() -> Result<Vec<Device>> {
    let mut list = Vec::new();
    for entry in fs::read_dir("/sys/class/tty").map_err(io)? {
        if let Some(device) = Device::inspect(&entry.map_err(io)?.file_name().to_string_lossy()) {
            list.push(device)
        }
    }
    list.sort_by(|a, b| a.usb.cmp(&b.usb));
    Ok(list)
}
pub struct Usb {
    port: TTYPort,
    last: Option<Instant>,
}
impl Transport for Usb {
    fn before_exchange(&mut self) {
        if let Some(end) = self.last {
            std::thread::sleep(Duration::from_millis(2).saturating_sub(end.elapsed()))
        }
    }
    fn exchange(&mut self, frame: &[u8]) -> Result<Vec<u8>> {
        let result = (|| {
            self.port.write_all(frame).map_err(io)?;
            let mut prefix = [0; 2];
            self.port.read_exact(&mut prefix).map_err(io)?;
            if prefix[0] != 0x65 || prefix[1] < 4 {
                return Err(Error::Protocol("USB-Kopf"));
            }
            let mut data = vec![0; 2 + prefix[1] as usize];
            data[..2].copy_from_slice(&prefix);
            self.port.read_exact(&mut data[2..]).map_err(io)?;
            Ok(data)
        })();
        self.last = Some(Instant::now());
        result
    }
}
