import { expect, test } from "bun:test"
import { capacitorTableSpec } from "lib/db/derivedtables/capacitor"

test("capacitor reads the voltage rating from the Voltage Rating attribute", () => {
  // C71687's catalog attributes have only "Voltage Rating", not "Voltage Rated"
  const [capacitor] = capacitorTableSpec.mapToTable([
    {
      lcsc: 71687,
      mfr: "GRM155R71A104KA01D",
      description:
        "100nF 10V X7R ±10% 0402 Multilayer Ceramic Capacitors MLCC - SMD/SMT ROHS",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: JSON.stringify([{ qFrom: 1, qTo: null, price: 0.0015 }]),
      package: "0402",
      extra: JSON.stringify({
        attributes: {
          Capacitance: "100nF",
          Tolerance: "±10%",
          "Voltage Rating": "10V",
          "Temperature Coefficient": "X7R",
        },
      }),
    } as any,
  ])

  expect(capacitor?.voltage_rating).toBe(10)
})
