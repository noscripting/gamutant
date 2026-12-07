# Writes this folder's tables from colour-science 0.4.7 (BSD-3-Clause), which redistributes the published data:
#   mallett2019-srgb.csv  Mallett & Yuksel 2019's sRGB reflectance basis (EGSR 2019, doi:10.2312/SR.20191216), 380 to
#                         780 nm a 5 nm: wavelength, the red, green and blue basis
#   illuminants.csv       CIE illuminants A, D50, D65, FL2, FL11 and LED-B1, relative spectral power (CIE 15:2004 tables /
#                         CIE 015:2018, https://law.resource.org/pub/us/cfr/ibr/003/cie.15.2004.tables.xls and
#                         http://files.cie.co.at/204.xls), on the same 5 nm grid
#   otsu2018.json         Otsu, Yamamoto & Hachisuka 2018's reference dataset (Computer Graphics Forum 37(6),
#                         doi:10.1111/cgf.13332): 8 clusters' means and three basis functions, 380 to 730 nm a 10 nm, and the
#                         selector tree over xy, and the matrix that puts their samples on the 5 nm grid
#   quality.json          each illuminant's CCT and Duv (Ohno 2013), CIE 13.3 Ra and R9 (CIE 1995), TM-30-18 Rf and Rg, as
#                         colour-science computes them
# Usage: <venv>/bin/python -I -W ignore export.py   (from this folder)
import json, numpy as np, colour
from colour.recovery import MSDS_BASIS_FUNCTIONS_sRGB_MALLETT2019 as B, SPECTRAL_SHAPE_sRGB_MALLETT2019 as SH
from colour.recovery.otsu2018 import DATASET_REFERENCE_OTSU2018 as O
ILL = ['A', 'D50', 'D65', 'FL2', 'FL11', 'LED-B1']
wl = B.wavelengths
with open('mallett2019-srgb.csv', 'w') as f:
    f.write('nm,r,g,b\n')
    for i, w in enumerate(wl): f.write(f'{w:g},' + ','.join(repr(float(v)) for v in B.values[i]) + '\n')
sds = {n: colour.SDS_ILLUMINANTS[n].copy().align(SH) for n in ILL}
with open('illuminants.csv', 'w') as f:
    f.write('nm,' + ','.join(ILL) + '\n')
    for i, w in enumerate(wl): f.write(f'{w:g},' + ','.join(repr(float(sds[n].values[i])) for n in ILL) + '\n')
# their 10 nm samples onto the 5 nm grid as colour-science aligns them (Sprague interpolation, constant past 730 nm): a
# matrix, column j the alignment of a reflectance that is 1 at sample j and 0 elsewhere
P = [colour.SpectralDistribution(np.eye(36)[j], O.shape.wavelengths).align(SH).values.tolist() for j in range(36)]
json.dump({'shape': [380, 730, 10], 'means': O.means.tolist(), 'basis': O.basis_functions.tolist(), 'selector': O.selector_array.tolist(), 'to5nm': [[P[j][i] for j in range(36)] for i in range(len(wl))]}, open('otsu2018.json', 'w'))
q = {}
for n in ILL:
    sd = colour.SDS_ILLUMINANTS[n]
    XYZ = colour.sd_to_XYZ(sd, method='Integration') / 100
    uv = colour.UCS_to_uv(colour.XYZ_to_UCS(XYZ))
    cct, duv = colour.uv_to_CCT(uv, 'Ohno 2013')
    cri = colour.colour_rendering_index(sd, additional_data=True)
    tm = colour.colour_fidelity_index(sd, additional_data=True, method='ANSI/IES TM-30-18')
    q[n] = {'cct': float(cct), 'duv': float(duv), 'Ra': float(cri.Q_a), 'R9': float(cri.Q_as[9].Q_a), 'Rf': float(tm.R_f), 'Rg': float(tm.R_g)}
json.dump(q, open('quality.json', 'w'), indent=1)
# the CIE 1931 2 degree observer colour ships against the repository's CVRL table (lab/kelvin/data/cie1931-2deg.csv)
cmfs = colour.MSDS_CMFS['CIE 1931 2 Degree Standard Observer']
rows = [l.split(',') for l in open('../../../../../../lab/kelvin/data/cie1931-2deg.csv').read().strip().split('\n')]
d = max(abs(float(r[k + 1]) - cmfs.values[int(float(r[0])) - 360][k]) for r in rows for k in range(3))
print('CMF table against colour-science:', d)
print(json.dumps(q, indent=1))
