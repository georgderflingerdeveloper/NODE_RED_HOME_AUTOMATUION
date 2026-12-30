#![forbid(unsafe_code)]
use picenter_eaton::{connect, run};
use xn300_usb::{Error, discover};

fn main() {
    run(|| {
        let devices = discover()?;
        let [device] = devices.as_slice() else {
            return Err(Error::Blocked("Genau ein XN300 erforderlich"));
        };
        connect(device.open()?)
    });
}
