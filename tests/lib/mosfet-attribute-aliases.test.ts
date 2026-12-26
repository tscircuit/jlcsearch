import { expect, test } from "bun:test"
import { mosfetTableSpec } from "lib/db/derivedtables/mosfet"

test("mosfet reads specs from the current catalog attribute names", () => {
  // C50132382's catalog attributes use only these key names
  const [mosfet] = mosfetTableSpec.mapToTable([
    {
      lcsc: 50132382,
      mfr: "HD504N060SG",
      description:
        "-55℃~+150℃ 1 N-channel 1.5V 11pF 35nC@10V 40V 485pF 65A 65W 6mΩ@10V 910pF PDFN-8(5x6) MOSFETs ROHS",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "PDFN-8(5x6)",
      extra: JSON.stringify({
        attributes: {
          "Current - Continuous Drain(Id)": "65A",
          "Drain to Source Voltage": "40V",
          "Gate Threshold Voltage (Vgs(th))": "1.5V",
          "Operating Temperature": "-55℃~+150℃",
          "Pd - Power Dissipation": "65W",
          "RDS(on)": "6mΩ@10V",
        },
      }),
    } as any,
  ])

  expect(mosfet?.drain_source_voltage).toBe(40)
  expect(mosfet?.continuous_drain_current).toBe(65)
  expect(mosfet?.gate_threshold_voltage).toBe(1.5)
  expect(mosfet?.power_dissipation).toBe(65)
  expect(mosfet?.operating_temp_min).toBe(-55)
  expect(mosfet?.operating_temp_max).toBe(150)
})
