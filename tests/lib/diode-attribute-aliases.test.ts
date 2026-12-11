import { expect, test } from "bun:test"
import { diodeTableSpec } from "lib/db/derivedtables/diode"

test("diode reads specs from the alternate catalog attribute names", () => {
  // C108803 and C19077402 catalog attributes, which use the alternate key names
  const [rectifier, zener] = diodeTableSpec.mapToTable([
    {
      lcsc: 108803,
      mfr: "1N4007W",
      description:
        "1.1V@1A 1A 1kV 5uA@1kV Independent SOD-123FL Diodes - General Purpose ROHS",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "SOD-123FL",
      extra: JSON.stringify({
        attributes: {
          "Current - Rectified": "1A",
          "Diode Configuration": "Standalone",
          "Reverse Leakage Current (Ir)": "5uA@1kV",
          "Voltage - DC Reverse(Vr)": "1kV",
          "Voltage - Forward(Vf@If)": "1.1V@1A",
        },
      }),
    } as any,
    {
      lcsc: 19077402,
      mfr: "BZT52C5V6",
      description: "",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "SOD-123",
      extra: JSON.stringify({
        attributes: {
          "Diode Configuration": "1 Independent",
          "Operating Junction Temperature Range": "-55℃~+150℃",
          "Pd - Power Dissipation": "350mW",
          "Reverse Leakage Current (Ir)": "1uA@2V",
          "Zener Voltage(Nom)": "5.6V",
        },
      }),
    } as any,
  ])

  expect(rectifier?.forward_voltage).toBe(1.1)
  expect(rectifier?.reverse_voltage).toBe(1000)
  expect(rectifier?.forward_current).toBe(1)
  expect(zener?.operating_temp_min).toBe(-55)
  expect(zener?.operating_temp_max).toBe(150)
  expect(zener?.power_dissipation_watts).toBe(0.35)
})
