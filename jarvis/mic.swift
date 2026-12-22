import CoreAudio
import Foundation
func addr(_ s: AudioObjectPropertySelector, _ e: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress { .init(mSelector: s, mScope: e, mElement: kAudioObjectPropertyElementMain) }
let sys = AudioObjectID(kAudioObjectSystemObject)
func padrao(_ s: AudioObjectPropertySelector) -> AudioObjectID { var a = addr(s), d = AudioObjectID(0), n = UInt32(4); AudioObjectGetPropertyData(sys, &a, 0, nil, &n, &d); return d }
func nome(_ d: AudioObjectID) -> String { var a = addr(kAudioObjectPropertyName), n = UInt32(8); var s: Unmanaged<CFString>?; AudioObjectGetPropertyData(d, &a, 0, nil, &n, &s); return s?.takeRetainedValue() as String? ?? "?" }
func taxa(_ d: AudioObjectID) -> Double { var a = addr(kAudioDevicePropertyNominalSampleRate), r = 0.0, n = UInt32(8); AudioObjectGetPropertyData(d, &a, 0, nil, &n, &r); return r }
func tipo(_ d: AudioObjectID) -> UInt32 { var a = addr(kAudioDevicePropertyTransportType), r = UInt32(0), n = UInt32(4); AudioObjectGetPropertyData(d, &a, 0, nil, &n, &r); return r }
func canaisEntrada(_ d: AudioObjectID) -> Int { var a = addr(kAudioDevicePropertyStreams, kAudioObjectPropertyScopeInput), n = UInt32(0); AudioObjectGetPropertyDataSize(d, &a, 0, nil, &n); return Int(n) / 4 }
if CommandLine.arguments.contains("macbook") {
  var a = addr(kAudioHardwarePropertyDevices), n = UInt32(0); AudioObjectGetPropertyDataSize(sys, &a, 0, nil, &n)
  var ds = [AudioObjectID](repeating: 0, count: Int(n) / 4); AudioObjectGetPropertyData(sys, &a, 0, nil, &n, &ds)
  if var d = ds.first(where: { tipo($0) == kAudioDeviceTransportTypeBuiltIn && canaisEntrada($0) > 0 }) { var b = addr(kAudioHardwarePropertyDefaultInputDevice); print("troca:", AudioObjectSetPropertyData(sys, &b, 0, nil, 4, &d) == 0) } else { print("sem microfone interno") }
  usleep(500000)
}
let e = padrao(kAudioHardwarePropertyDefaultInputDevice), o = padrao(kAudioHardwarePropertyDefaultOutputDevice)
print("entrada: \(nome(e)) \(taxa(e)) | saída: \(nome(o)) \(taxa(o))")
