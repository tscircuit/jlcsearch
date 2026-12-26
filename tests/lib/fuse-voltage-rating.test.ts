import { expect, test } from "bun:test"
import { fuseTableSpec } from "lib/db/derivedtables/fuse"

test("fuse voltage_rating is read from the Voltage - Max attribute", () => {
  // LCSC C48392676 (BSMD2920L-1000-24V)
  const [fuse] = fuseTableSpec.mapToTable([
    {
      lcsc: 48392676,
      mfr: "BSMD2920L-1000-24V",
      description: "",
      stock: 0,
      basic: 0,
      preferred: 0,
      price: "[]",
      package: "2920",
      extra: JSON.stringify({
        attributes: {
          "Current - Max": "30A",
          "Hold Current": "10A",
          "Trip Current": "20A",
          "Voltage - Max": "24V",
        },
      }),
    } as any,
  ])

  expect(fuse?.voltage_rating).toBe(24)
})
