import Foundation
import Virtualization

let config = VZVirtualMachineConfiguration()
let loader = VZLinuxBootLoader(kernelURL: URL(fileURLWithPath: CommandLine.arguments[1]))
loader.initialRamdiskURL = URL(fileURLWithPath: CommandLine.arguments[2])
loader.commandLine = "console=hvc0 rdinit=/init loglevel=5 panic=0"
config.bootLoader = loader
config.cpuCount = 2
config.memorySize = 512 * 1024 * 1024
config.entropyDevices = [VZVirtioEntropyDeviceConfiguration()]
let serial = VZVirtioConsoleDeviceSerialPortConfiguration()
let output = Pipe()
serial.attachment = VZFileHandleSerialPortAttachment(fileHandleForReading: nil, fileHandleForWriting: output.fileHandleForWriting)
DispatchQueue.global().async {
    var tail = ""
    while true {
        let data = output.fileHandleForReading.availableData
        if data.isEmpty { exit(1) }
        FileHandle.standardOutput.write(data)
        tail += String(decoding: data, as: UTF8.self)
        if tail.contains("EASYWRT_FAIL") || tail.contains("Kernel panic") { exit(1) }
        // Forward the suite-specific marker even if the serial read split the line.
        if let marker = tail.range(of: "EASYWRT_PASS"), tail[marker.upperBound...].utf8.contains(10) { exit(0) }
        tail = String(tail.suffix(128))
    }
}
config.serialPorts = [serial]
try config.validate()
let vm = VZVirtualMachine(configuration: config)
vm.start { result in
    if case .failure(let error) = result { print(error); exit(1) }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 120) { exit(1) }
dispatchMain()
