//! Virtuelles Rack für die Inbetriebnahme ohne USB. Kein Simulationsschalter im Produktivprogramm.
use picenter_eaton::{MODULES, SERIAL, connect, run};
use xn300_usb::{Error, Result, Transport};

fn crc(data: &[u8]) -> [u8; 2] {
    let mut c = 0u16;
    for &byte in data {
        c ^= byte as u16;
        for _ in 0..8 {
            c = (c >> 1) ^ if c & 1 == 1 { 0xa001 } else { 0 };
        }
    }
    c.to_le_bytes()
}

struct VirtualRack {
    config: Vec<u8>,
    pos: usize,
}

impl VirtualRack {
    fn new() -> Self {
        let length = 32 + 24 * MODULES.len();
        let mut config = vec![0; length];
        config[..2].copy_from_slice(&(length as u16).to_le_bytes());
        config[8] = MODULES.len() as u8;
        config[20..28].copy_from_slice(SERIAL.as_bytes());
        for (i, id) in MODULES.iter().enumerate() {
            config[32 + i * 24..34 + i * 24].copy_from_slice(&id.to_le_bytes());
        }
        let sum = crc(&config[4..]);
        config[2..4].copy_from_slice(&sum);
        Self { config, pos: 0 }
    }
}

impl Transport for VirtualRack {
    fn exchange(&mut self, f: &[u8]) -> Result<Vec<u8>> {
        let mut left = 0;
        let data = match f[4] {
            0x80 => vec![0x80, 0x71],
            0x31 => {
                if f[2] == 0 {
                    self.pos = 0;
                }
                let end = (self.pos + 80).min(self.config.len());
                let d = self.config[self.pos..end].to_vec();
                self.pos = end;
                left = (self.config.len() - end).div_ceil(80) as u8;
                d
            }
            0x34 => match f[9] {
                0x17 => {
                    let mut b = vec![0; 23];
                    b[..4].copy_from_slice(&[15, 0, 23, 0]);
                    b
                }
                0x32 => {
                    let sub = f[13];
                    let mut d = vec![0, 0, 0x32, 0, f[11], f[12], sub, sub, 0, 0, sub, 0];
                    match (f[11], sub) {
                        (1, 0) => {
                            let fault = std::env::var("LAB_FAULT").unwrap();
                            d.push(u8::from(std::path::Path::new(&fault).exists()) * 4);
                        }
                        (0x27, 0) => d.push(MODULES.len() as u8),
                        (0x27, n) => d.extend(MODULES[n as usize - 1].to_le_bytes()),
                        _ => panic!("Unerwartete Objektabfrage"),
                    }
                    d[0] = d.len() as u8;
                    d[8] = d[0] - 4;
                    d[11] = d[0] - 12;
                    d
                }
                0x10 => {
                    let slot = f[11] as usize;
                    let raw = match MODULES[slot - 1] {
                        8020 if slot == 1 => {
                            let file = std::env::var("LAB_INPUT").unwrap();
                            let bits = std::fs::read_to_string(file).unwrap_or_default();
                            vec![bits.trim().parse::<u8>().map_err(|_| Error::Closed)?, 0]
                        }
                        8020 => vec![0; 2],
                        8018 => vec![0],
                        8005 => vec![0; 3],
                        8008 | 8013 => vec![0; 18],
                        _ => unreachable!(),
                    };
                    let mut d = vec![4 + raw.len() as u8, 0, 16, 0];
                    d.extend(raw);
                    d
                }
                _ => panic!("Eaton-Schreibversuch"),
            },
            _ => panic!("Unerwarteter Befehl"),
        };
        let mut frame = vec![0x65, data.len() as u8 + 4, 0, left];
        frame.extend(data);
        frame.extend(crc(&frame[1..]));
        Ok(frame)
    }
}

fn main() {
    run(|| connect(VirtualRack::new()));
}
