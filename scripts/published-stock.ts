import type { StockSyncTarget } from "./live-stock-policy"

// Only tables published by sync-db.sh are eligible. A regression test keeps
// this allowlist aligned with that manifest; staging/backup tables stay out.
export const PUBLISHED_STOCK_TABLES = new Set(
  `
  component_catalog search_index
  accelerometer adc analog_multiplexer barrel_jack battery_holder bjt_transistor
  ble_chip ble_module boost_converter buck_boost_converter buzzer capacitor dac
  diode dram ethernet_controller psram dimm_connector fpc_connector fpga fuse
  gas_sensor gyroscope header humidity_sensor hdmi_port io_expander jst_connector lcd_display ldo
  led led_dot_matrix_display led_driver led_segment_display led_with_ic
  linux_capable_processor microcontroller micro_usb_connector mosfet npu_chip
  oled_display pcie_m2_connector photo_diode optical_sensor potentiometer pressure_sensor relay
  stepper_motor_driver resistor resistor_array sodimm_connector
  spring_clamp_terminal_block switch usb_c_connector voltage_regulator
  wifi_module wire_to_board_connector
`
    .trim()
    .split(/\s+/),
)

// The staff Worker binds one ID. The scheduled job batches validated IDs.
// Read back the winning observation so an older write cannot revert stock.
export function publishedStockUpdates(
  targets: StockSyncTarget[],
  ids: number[] | "?1",
  { restoreOnly = false } = {},
) {
  if (
    ids !== "?1" &&
    (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0))
  )
    throw new Error("Invalid stock IDs")
  const lcsc = ids === "?1" ? ids : ids.join(",")
  // Recheck both sides at write time. A check racing the repair may have
  // published a new count, including a zero or a confirmed absence.
  const guard = restoreOnly
    ? "AND target.stock IS NULL AND live.expired=1 AND live.observed_stock IS NOT NULL"
    : ""
  const stock = "live.observed_stock"
  const available = `CASE WHEN ${stock} > 0 THEN 1 ELSE 0 END`
  return targets
    .filter(({ name }) => PUBLISHED_STOCK_TABLES.has(name))
    .map(
      ({ name, has_in_stock }) =>
        `UPDATE "${name}" AS target SET stock=${stock}
    ${has_in_stock ? `, in_stock=${available}` : ""}
    FROM _jlcsearch_live_stock AS live
    WHERE target.lcsc IN (${lcsc})
      AND live.lcsc=target.lcsc ${guard}
      AND (target.stock IS NOT ${stock}${has_in_stock ? ` OR target.in_stock IS NOT (${available})` : ""})`,
    )
}
