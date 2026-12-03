"""Independent real-file check of FINDU's unadjusted RAC / clock statistics and raw availability.

Usage: python tests/check-product-reference.py comparison.json ref.sp3 test.sp3 ref.clk test.clk
The JSON is written by the ignored Rust compares_real_products test with FINDU_CMP_JSON.
Uses the reference package's geocentric/inertial frame, with an independent central derivative stencil.
Inputs must be GPST products from 2017-2026 (GPST-UTC = 18 s).
"""
import collections
import datetime as dt
import json
import math
import statistics
import sys


def epoch(parts):
    y, mo, d, h, mi = map(int, parts[:5])
    assert 2017 <= y <= 2026, 'This fixture checker uses the 2017-2026 leap-second offset'
    return int((dt.datetime(y, mo, d, tzinfo=dt.timezone.utc).timestamp()
                + h * 3600 + mi * 60 + float(parts[5])) * 1000) - 18000


def sp3(path):
    result = collections.defaultdict(dict)
    with open(path, encoding='ascii', errors='replace') as file:
        for line in file:
            if line.startswith('*'):
                t = epoch(line[1:].split())
            elif line.startswith('P'):
                p = [float(line[4 + i * 14:18 + i * 14]) * 1000 for i in range(3)]
                if any(p) and all(map(math.isfinite, p)):
                    result[line[1:4]][t] = p
    return result


def clk(path):
    result = collections.defaultdict(dict)
    with open(path, encoding='ascii', errors='replace') as file:
        for line in file:
            if line.startswith('AS '):
                p = line.split()
                result[p[1]][epoch(p[2:8])] = float(p[9].replace('D', 'E'))
    return result


def dot(a, b):
    return sum(x * y for x, y in zip(a, b))


def unit(v):
    length = math.sqrt(dot(v, v))
    return [x / length for x in v]


def cross(a, b):
    return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]


def main():
    output, ref_path, test_path, rc_path, tc_path = sys.argv[1:]
    result = json.load(open(output, encoding='utf-8'))[0]
    assert not result['apc'], 'This check expects no radial constant removal'
    ref, test, rc, tc = sp3(ref_path), sp3(test_path), clk(rc_path), clk(tc_path)
    axes = {}
    weights = [1 / 280, -4 / 105, 1 / 5, -4 / 5, 0, 4 / 5, -1 / 5, 4 / 105, -1 / 280]
    for sat, records in ref.items():
        times = sorted(records)
        for i in range(4, len(times) - 4):
            nodes = times[i - 4:i + 5]
            step = nodes[1] - nodes[0]
            if any(b - a != step for a, b in zip(nodes, nodes[1:])):
                continue
            p = records[times[i]]
            v = [sum(w * records[t][axis] for w, t in zip(weights, nodes)) / (step / 1000)
                 for axis in range(3)]
            v[0] -= 7.2921151467e-5 * p[1]
            v[1] += 7.2921151467e-5 * p[0]
            r, c = unit(p), unit(cross(p, v))
            axes[sat, times[i]] = [r, cross(c, r), c]
    errors = []
    samples = 0
    for s in result['satellites']:
        sat = s['sat']
        values = collections.defaultdict(list)
        for t, p in test[sat].items():
            if (sat, t) not in axes:
                continue
            delta = [x - y for x, y in zip(p, ref[sat][t])]
            for key, axis in zip('rac', axes[sat, t]):
                values[key].append(dot(delta, axis))
            values['d3'].append(math.sqrt(dot(delta, delta)))
            samples += 1
        for key, v in values.items():
            assert len(v) == s[key]['n']
            for stat, actual in [('mean', statistics.mean(v)), ('rms', math.sqrt(statistics.mean(x * x for x in v))),
                                 ('std', statistics.stdev(v) if len(v) > 1 else 0), ('max', max(map(abs, v)))]:
                errors.append(abs(actual - s[key][stat]))
    assert max(errors) < 1e-7, max(errors)
    groups = collections.defaultdict(dict)
    for s in result['satellites']:
        sat = s['sat']
        for t in rc[sat].keys() & tc[sat].keys():
            groups[sat[0], t][sat] = (tc[sat][t] - rc[sat][t]) * 299792458.0
    clocks = collections.defaultdict(list)
    for values in groups.values():
        if len(values) >= 4:
            median = statistics.median(values.values())
            for sat, value in values.items():
                clocks[sat].append(value - median)
    for s in result['satellites']:
        v = clocks[s['sat']]
        assert len(v) == s['clock']['n']
        if v:
            assert abs(statistics.stdev(v) - s['clock']['std']) < 1e-7
    for a in result['availability']:
        source = test if a['kind'] == 'orbit' else tc
        step = round(a['stepSeconds'] * 1000)
        for s in a['satellites']:
            times = source.get(s['sat'], {})
            expected = set(range(a['start'], a['end'], step))
            present = expected.intersection(times)
            drawn = {t for start, end in s['spans'] for t in range(start, end, step)}
            assert len(expected) == a['expected']
            assert len(present) == s['available']
            assert present == drawn
    print(json.dumps({'satellites': len(result['satellites']), 'orbitSamples': samples,
                      'maxStatisticDifferenceMetres': max(errors), 'clockStatistics': 'passed',
                      'availabilityCountsAndIntervals': 'passed'}, indent=2))


if __name__ == '__main__':
    main()
