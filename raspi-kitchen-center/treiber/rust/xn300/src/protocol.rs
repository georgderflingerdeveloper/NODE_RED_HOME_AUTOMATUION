use super::*;
use Error::Protocol;
fn model(id: u16) -> String {
    match id {
        8001 => "XN-322-20DI-PD".into(),
        8002 => "XN-322-20DI-PCNT".into(),
        8003 => "XN-322-20DI-PF".into(),
        8004 => "XN-322-12DO-P17".into(),
        8005 => "XN-322-16DO-P05".into(),
        8006 => "XN-322-2DMS-WM".into(),
        8007 => "XN-322-4AI-PTNI".into(),
        8008 => "XN-322-7AI-U2PT".into(),
        8009 => "XN-322-8AI-I".into(),
        8010 => "XN-322-10AI-TEKT".into(),
        8011 => "XN-322-8AIO-U2".into(),
        8012 => "XN-322-8AIO-I".into(),
        8013 => "XN-322-8AO-U2".into(),
        8014 => "XN-322-1DCD-B35".into(),
        8015 => "XN-322-1CNT-8DIO".into(),
        8016 => "XN-322-2SSI".into(),
        8018 => "XN-322-4DO-RNO".into(),
        8019 => "XN-322-20DI-ND".into(),
        8020 => "XN-322-16DI-PD".into(),
        8021 => "XN-322-8DI-PD".into(),
        8022 => "XN-322-16DIO-PD05".into(),
        8023 => "XN-322-16DIO-PC05".into(),
        8024 => "XN-322-8DIO-PD05".into(),
        8025 => "XN-322-8DO-P05".into(),
        8026 => "XN-322-4AIO-U2".into(),
        8027 => "XN-322-4AIO-I".into(),
        _ => format!("Typ {id}"),
    }
}
pub(super) fn crc(bytes: &[u8]) -> u16 {
    let mut c = 0u16;
    for &byte in bytes {
        c ^= byte as u16;
        for _ in 0..8 {
            c = (c >> 1) ^ if c & 1 == 1 { 0xa001 } else { 0 };
        }
    }
    c
}
fn word(bytes: &[u8]) -> u16 {
    u16::from_le_bytes([bytes[0], bytes[1]])
}
fn text(bytes: &[u8]) -> Result<String> {
    let s = bytes.split(|b| *b == 0).next().unwrap_or_default();
    if !s.iter().all(|b| b.is_ascii_graphic() || *b == b' ') {
        return Err(Protocol("Kennung"));
    }
    Ok(String::from_utf8_lossy(s).trim().to_owned())
}
pub(super) struct Bus<T> {
    pub transport: T,
    pub metrics: Metrics,
}
impl<T: Transport> Bus<T> {
    fn packet(&mut self, cmd: &[u8], left: Option<u8>) -> Result<(Vec<u8>, u8)> {
        if cmd.len() > 253 {
            return Err(Protocol("Anfragelänge"));
        }
        let mut frame = vec![0x45, (cmd.len() + 2) as u8];
        frame.extend(cmd);
        frame.extend(crc(&frame[1..]).to_le_bytes());
        self.transport.before_exchange();
        self.metrics.measure("usb", || {
            let f = self.transport.exchange(&frame)?;
            if f.len() < 6
                || f[0] != 0x65
                || f.len() != f[1] as usize + 2
                || crc(&f[1..f.len() - 2]) != word(&f[f.len() - 2..])
            {
                return Err(Protocol("Rahmen oder CRC"));
            }
            if f[2] != 0 || f[3] > 10 || left.is_some_and(|x| x != f[3]) {
                return Err(Protocol("Status oder Blockfolge"));
            }
            Ok((f[4..f.len() - 2].to_vec(), f[3]))
        })
    }
    pub fn command(&mut self, cmd: &[u8]) -> Result<Vec<u8>> {
        Ok(self.packet(cmd, Some(0))?.0)
    }
    pub fn config(&mut self, which: u8) -> Result<Vec<u8>> {
        let (mut d, n) = self.packet(&[0, 0, 0x31, which, 0], None)?;
        for left in (0..n).rev() {
            d.extend(self.packet(&[128, 0, 0x31, which, 128], Some(left))?.0);
        }
        if d.len() < 4 || word(&d) as usize != d.len() || word(&d[2..]) != crc(&d[4..]) {
            return Err(Protocol("Konfiguration"));
        }
        if which == 2 && d.len() == 28 && d[4..].iter().all(|&b| b == 0) {
            return Ok(vec![]);
        }
        if d.len() < 32 || word(&d[8..]) > 32 || d.len() != 32 + 24 * word(&d[8..]) as usize {
            return Err(Protocol("Modulanzahl"));
        }
        // Die Prüfsumme und der Lesezähler sind keine Rackidentität.
        d[2..4].fill(0);
        d[11] = 0;
        Ok(d)
    }
    pub fn number(&mut self, index: u16, sub: u8) -> Result<u16> {
        let [lo, hi] = index.to_le_bytes();
        let d = self.command(&[0, 0, 0x34, 0, 0, 10, 0, 0x32, 0, lo, hi, sub, sub, 32, 0])?;
        if !matches!(d.len(), 13 | 14 | 16)
            || word(&d) as usize != d.len()
            || d[2..8] != [0x32, 0, lo, hi, sub, sub]
            || word(&d[8..]) as usize != d.len() - 4
            || d[10] != sub
            || d[11] as usize != d.len() - 12
            || d.get(14..).is_some_and(|s| s.iter().any(|&b| b != 0))
        {
            return Err(Protocol("Objektantwort"));
        }
        Ok(u16::from_le_bytes([d[12], d.get(13).copied().unwrap_or(0)]))
    }
    pub fn active(&mut self) -> Result<bool> {
        let d = self.command(&[0, 0, 0x34, 0, 0, 5, 0, 0x17, 0, 0])?;
        if d.len() != 23 || d[..4] != [15, 0, 0x17, 0] {
            return Err(Protocol("Gatewaystatus"));
        }
        Ok(d[18] & 4 != 0)
    }
    pub fn check_layout(&mut self, s: &Snapshot) -> Result<()> {
        if self.config(1)? != s.actual {
            return Err(Error::Changed);
        }
        Ok(())
    }
    pub fn sample(&mut self, m: &mut Module) -> Result<()> {
        self.metrics
            .clone()
            .measure(&format!("slot.{}", m.slot), || {
                let d = self.command(&[
                    0,
                    0,
                    0x34,
                    0,
                    0,
                    12,
                    0,
                    0x10,
                    0,
                    m.slot as u8,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                    0,
                ])?;
                if d.len() < 4 || word(&d) as usize != d.len() || d[2..4] != [0x10, 0] {
                    return Err(Protocol("Prozessdaten"));
                }
                let b = &d[4..];
                m.diagnostic = 0;
                m.channels = match (m.id, b.len()) {
                    (8020, 2) => (0..16)
                        .map(|i| Value::DI {
                            value: word(b) & (1 << i) != 0,
                        })
                        .collect(),
                    (8018, 1) if b[0] <= 15 => (0..4)
                        .map(|i| Value::DO {
                            setpoint: b[0] & (1 << i) != 0,
                        })
                        .collect(),
                    (8005, 3) => {
                        m.diagnostic = b[2] as u16;
                        (0..16)
                            .map(|i| Value::DO {
                                setpoint: word(b) & (1 << i) != 0,
                            })
                            .collect()
                    }
                    (8013, 18) => {
                        m.diagnostic = word(&b[16..]);
                        (0..8)
                            .map(|i| Value::AO {
                                setpoint: word(&b[2 * i..]) as i16,
                            })
                            .collect()
                    }
                    (8008, 18 | 20) => {
                        m.diagnostic = word(b);
                        (0..7)
                            .map(|i| {
                                let raw = word(&b[2 + 2 * i..]) as i16;
                                let wire_break = word(&b[16..]) & (1 << i) != 0;
                                Value::AI {
                                    raw,
                                    value: (!wire_break).then_some(raw),
                                    wire_break,
                                }
                            })
                            .collect()
                    }
                    (8020 | 8018 | 8005 | 8008 | 8013, _) => {
                        return Err(Protocol("Modullänge oder Ausgangsmaske"));
                    }
                    _ => Vec::new(),
                };
                m.raw = b.to_vec();
                Ok(())
            })
    }
    pub fn scan(&mut self) -> Result<Snapshot> {
        if self.command(&[0, 0, 0x80, 0, 0])? != [0x80, 0x71] {
            return Err(Protocol("Gatewaytyp"));
        }
        let actual = self.config(1)?;
        let serial = text(&actual[20..32])?;
        let project = self.config(2)?;
        let planned: Vec<_> = project
            .get(32..)
            .unwrap_or_default()
            .as_chunks::<24>()
            .0
            .iter()
            .map(|bytes| word(bytes))
            .collect();
        let manual = self.active()?;
        let error = self.number(0x1001, 0)?;
        if serial.is_empty() || self.number(0x1027, 0)? != word(&actual[8..]) {
            return Err(Protocol("Rackkennung oder Modulanzahl"));
        }
        let mut modules = Vec::new();
        for (i, b) in actual[32..].as_chunks::<24>().0.iter().enumerate() {
            let slot = i + 1;
            let id = word(b);
            if self.number(0x1027, slot as u8)? != id {
                return Err(Error::Changed);
            }
            let mut m = Module {
                slot,
                id,
                serial: text(&b[8..20])?,
                model: model(id),
                channels: vec![],
                raw: vec![],
                diagnostic: 0,
            };
            self.sample(&mut m)?;
            modules.push(m);
        }
        let mismatch = (0..modules.len().max(planned.len()))
            .filter(|&i| modules.get(i).map(|m| m.id) != planned.get(i).copied())
            .map(|i| i + 1)
            .collect();
        let s = Snapshot {
            gateway: "XN-312-GW-CAN",
            serial,
            modules,
            planned,
            mismatch,
            error,
            manual,
            actual,
            project,
        };
        self.check_layout(&s)?;
        Ok(s)
    }
}
