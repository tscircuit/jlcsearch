import { expect, test } from "bun:test"
import { voltageRegulatorTableSpec } from "lib/db/derivedtables/voltage_regulator"

test("voltage regulator reads supply, dropout, standby current and noise attributes", () => {
  // C892059 (NCP115CMX150TCG) catalog attributes, as stored by JLCPCB
  const [regulator] = voltageRegulatorTableSpec.mapToTable([
    {
      lcsc: 892059,
      mfr: "NCP115CMX150TCG",
      description: "",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "XDFN-4-EP(1x1)",
      extra: JSON.stringify({
        attributes: {
          Noise: "70uVrms",
          "Operating Temperature": "-40℃~+85℃@(Tj)",
          "Output Current": "300mA",
          "Output Type": "Fixed",
          "Output Voltage": "1.5V",
          "Voltage - Supply": "5.5V",
          "Voltage Dropout": "250mV@(300mA)",
          "standby current": "50uA",
        },
      }),
    } as any,
  ])

  expect(regulator?.input_voltage_max).toBe(5.5)
  expect(regulator?.input_voltage_min).toBe(1.75)
  expect(regulator?.dropout_voltage).toBe(0.25)
  expect(regulator?.quiescent_current).toBe(50e-6)
  expect(regulator?.output_noise_uvrms).toBe(70)
})
