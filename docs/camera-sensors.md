# Camera Sensors

Find [Camera Sensors](https://jlcsearch.tscircuit.com/camera_sensors/list)
on the home page by typing **camera**, **CMOS sensors** or **image sensors**.
For photos or video, start with
[in-stock CMOS area sensors](https://jlcsearch.tscircuit.com/camera_sensors/list?sensor_type=CMOS&array_type=Area&in_stock=true).
The [camera module shortcut](https://jlcsearch.tscircuit.com/camera_sensors/list?package=Module&in_stock=true)
shows available parts with the `Module` package. When the supplier omits
the package, we use this label for the documented modules below.

The JSON endpoint accepts the same filters. For example,
`/camera_sensors/list.json?sensor_type=CMOS&array_type=Area&shutter=Global&stock_min=10`
returns global-shutter CMOS area parts with at least ten units in stock.
An unknown stock count is excluded from both Yes and No in the In Stock filter.

Resolution describes the active pixel array. Video output can use a smaller crop.
Single-line arrays and the three-row color scanners
[µPD8872](https://www.renesas.com/en/document/dst/upd8872-data-sheet#page=3),
[µPD8874](https://www.renesas.com/en/document/dst/upd8874-data-sheet#page=3) and
[µPD8880](https://www.renesas.com/en/document/dst/upd8880-data-sheet#page=3)
are marked Linear. Arrays with more than three pixels along both axes are
marked Area. A blank specification means the value is unknown.

The page shares the Optical Sensors refresh. It uses the Image Sensors
catalog and two verified entries from Sensor Modules, the Waveshare OV2640
Camera Board and Sony IMX335LQN-C. Missing live specifications are retained
from the archive.

## Sources for missing specifications

The importer prefers explicit catalog attributes and descriptions. The following
references supply missing values for specific models.

| Sensor | Type | Active array | Shutter if documented |
| --- | --- | --- | --- |
| [Hamamatsu S13131-1536](https://www.hamamatsu.com/us/en/product/optical-sensors/image-sensor/ccd-cmos-nmos-image-sensor/line-sensor/for-industry/S13131-1536.html) | CMOS | 1536×1 | |
| [Hamamatsu S10227-10](https://www.hamamatsu.com/us/en/product/optical-sensors/image-sensor/ccd-cmos-nmos-image-sensor/line-sensor/for-industry/S10227-10.html) | CMOS | 512×1 | |
| [Toshiba TCD1103GFG](https://toshiba.semicon-storage.com/info/TCD1103GFG_Web_Datasheet_en_20190124.pdf?did=13705&prodName=TCD1103GFG) | CCD | 1500×1 | |
| [Toshiba TCD1209DG](https://toshiba.semicon-storage.com/info/TCD1209DG_Web_Datasheet_en_20190108.pdf?did=13707&prodName=TCD1209DG) | CCD | 2048×1 | |
| [Toshiba TCD1254GFG](https://toshiba.semicon-storage.com/us/semiconductor/product/linear-image-sensors/detail.TCD1254GFG.html) | CCD | 2500×1 | |
| [Toshiba TCD1304DG](https://toshiba.semicon-storage.com/eu/semiconductor/product/linear-image-sensors/detail.TCD1304DG.html) | CCD | 3648×1 | |
| [onsemi AR0136AT](https://www.techinsights.com/products/pkg-2103-804) | CMOS | 1280×960 | |
| [onsemi AR0143AT](https://www.onsemi.com/parametrics/AR0143AT/create-overview-pdf) | CMOS | 1344×968 | Rolling |
| [onsemi AR0233AT](https://www.onsemi.com/parametrics/AR0233AT/create-overview-pdf) | CMOS | 2048×1280 | Rolling |
| [Sony IMX335LQN](https://www.sony-semicon.com/files/62/pdf/p-12_IMX335LLN_LQN_Flyer.pdf#page=4) | CMOS | 2616×1960 | |
| [Sony IMX377CQT in 4:3 mode](https://www.npk-photonica.ru/upload/iblock/385/385ef2ecf45c7197a8bd2d7a5bff15ef.pdf#page=2) | CMOS | 4024×3036 | |
| [Sony IMX385LQR](https://en.sunnywale.com/uploadfile/2022/0608/IMX385LQR%20Full%20datasheet_Awin.pdf#page=2) | CMOS | 1937×1097 | |
| [Sony IMX415-AAQR](https://www.sony-semicon.com/files/62/pdf/p-12_IMX415-AAQR_AAMR_Flyer.pdf#page=2) | CMOS | 3864×2176 | |
| [Sony IMX515-AAQN](https://www.sony-semicon.com/files/62/pdf/p-12_IMX515-AAQN_Flyer.pdf#page=2) | CMOS | 3864×2176 | |
| [Sony IMX675-AAQR](https://www.sony-semicon.com/files/62/flyer_security/IMX675-AAQR_Flyer.pdf#page=2) | CMOS | 2608×1960 | |
| [Sony IMX678-AAQR / AAQR1](https://www.sony-semicon.com/files/62/flyer_security/IMX678-AAQR_AAQR1_Flyer.pdf#page=2) | CMOS | 3856×2176 | |
| [Melexis MLX90640](https://www.melexis.com/en/product/mlx90640/far-infrared-thermal-sensor-array) | Thermal | 32×24 | |
| [LCKFB module](https://wiki.lckfb.com/zh-hans/lushan-pi-k230/image-recog/use-sensor.html) with [GalaxyCore GC2093](https://ydscam.net/PDF/EN/YDS-USB-1747%20V1%202MP%201747%20GalaxyCore%20GC2093%20M7%20Fixed%20Focus%20USB%202.0%20Camera%20Module.pdf#page=13) | CMOS | 1920×1080 | Rolling |
| [ST CAM-5G0-079CLR and 158CLR modules](https://www.st.com/resource/en/data_brief/cam-55g0.pdf#page=3) with [VD55G0](https://www.st.com/en/imaging-and-photonics-solutions/vd55g0.html) | CMOS | 644×604 | Global |
| [Waveshare camera board](https://www.waveshare.com/product/ov2640-camera-board.htm) with [OmniVision OV2640](https://dl.espressif.com/dl/schematics/Camera_OV2640.pdf#page=3) | CMOS | 1632×1220 | |

## Catalog exclusions

JLCPCB also files companion chips under Image Sensors. The camera page excludes
image processors and bridges from OmniVision
([OV491](https://www.ovt.com/products/ov491/), [OV580](https://www.ovt.com/products/ov580/),
[OV680](https://www.ovt.com/products/ov680/), [OAH0428](https://www.ovt.com/products/oah0428/)),
Analog Devices ([ADSD3500](https://www.analog.com/en/products/ADSD3500.html),
[AD9821](https://www.analog.com/en/products/ad9821.html)) and
[onsemi AP0101CS](https://www.onsemi.com/download/data-sheet/pdf/ap0101cs-d.pdf).
The [TI OPT9221 controller](https://www.ti.com/lit/ds/symlink/opt9221.pdf) and
[ST STMIPID02 deserializer](https://www.st.com/resource/en/application_note/an5470-stm32mp1-series-interfacing-with-a-mipi-csi2-camera-stmicroelectronics.pdf#page=4)
are excluded for the same reason.
