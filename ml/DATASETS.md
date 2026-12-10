# Datasets

Used for offline evaluation only. Nothing here is redistributed in this repository; `ml/.data/`
is gitignored and filled on demand by `make ml-eval`.

## DCASE 2020 Challenge Task 2, development dataset (MIMII subset)

- Record: <https://zenodo.org/records/3678171> (DOI 10.5281/zenodo.3678171)
- Title: "DCASE 2020 Challenge Task 2 Development Dataset"
- License: **CC BY-NC-SA 4.0** (Creative Commons Attribution-NonCommercial-ShareAlike 4.0), as
  stated on the Zenodo record. Non-commercial use only: fine for evaluating the detector in this
  open-source project, but the clips (and anything derived from them) must not be used in a
  commercial product or shipped with one. Nothing from the dataset is committed.
- Content: 10-second, 16 kHz, 16-bit mono clips of machines running normally (`train/`) and
  normally or with a real fault (`test/`), 4 to 7 machine IDs per type.
- Files on the record (sizes and MD5 as listed by Zenodo):

| Machine type | File | Size (bytes) | MD5 |
|---|---|---|---|
| fan | `dev_data_fan.zip` | 1354774772 | `649bdfc06263ae7a838963f43b6641e6` |
| pump (used) | `dev_data_pump.zip` | 1031279015 | `90e7091ef722b7238a7f1009365779cd` |
| slider | `dev_data_slider.zip` | 1002998966 | `da24a757719f0d94d5aa2d646bbfdc86` |
| valve | `dev_data_valve.zip` | 1013925627 | `34d2672f55bb041589ef79c10dc89934` |

The ToyADMOS parts of the record (`dev_data_ToyCar.zip`, `dev_data_ToyConveyor.zip`, about 1.8 GB
each) are not used.

`ml/sentinela_ml/dcase.py` downloads one file (resumable), checks the size and MD5 and refuses to
continue on a mismatch; the SHA-256 it computes goes into the results file.

### Citation

The record asks users to cite the DCASE 2020 Task 2 challenge description and the MIMII dataset
paper (Purohit et al., DCASE 2019 Workshop); use the references on the Zenodo record page.
