#!/usr/bin/env python
"""
生成 MF4 测试夹具（需要 `pip install asammdf`）。

用法：
    pip install asammdf
    python test/fixtures/generate-mf4.py

生成：
    uniform.mf4     1 kHz / 10 s，含 3.0 s 阶跃、5.0 s 单点尖峰、Torque 0..6 s 恒定
    multigroup.mf4  两个 channel group，采样率分别为 1 kHz 与 10 Hz
    compressed.mf4  uniform 的 DLDC（transposed deflate）压缩版本
"""
import datetime
import os
import sys

import numpy as np
from asammdf import MDF, Signal
from asammdf.blocks.v4_constants import CompressionAlgorithm

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = HERE


def build_signals():
    rng = np.random.default_rng(42)
    t = np.arange(0, 10, 0.001)
    n = t.size

    speed = 50 + 0.5 * t
    speed[t >= 3.0] += 10.0
    speed[int(5.0 / 0.001)] += 25.0
    speed += rng.normal(0, 0.05, n)

    temp = 80 + 5 * np.sin(2 * np.pi * 0.2 * t) + rng.normal(0, 0.02, n)
    status = np.zeros(n, dtype=np.uint8)
    status[t >= 7.0] = 1
    status[(t >= 7.5) & (t < 8.5)] = 2
    torque = np.where(t < 6.0, 100.0, 100.0 + (t - 6.0) * 10)

    return [
        Signal(samples=speed.astype(np.float64), timestamps=t, name="VehicleSpeed", unit="km/h"),
        Signal(samples=temp.astype(np.float64), timestamps=t, name="CoolantTemp", unit="degC"),
        Signal(samples=status, timestamps=t, name="GearStatus", unit=""),
        Signal(samples=torque.astype(np.float64), timestamps=t, name="Torque", unit="Nm"),
    ]


def main():
    signals = build_signals()

    mdf = MDF(version="4.10")
    mdf.append(signals, comment="tsa test fixture")
    mdf.header.start_time = datetime.datetime(2026, 1, 2, 3, 4, 5, tzinfo=datetime.timezone.utc)
    mdf.save(os.path.join(OUT, "uniform.mf4"), overwrite=True)
    mdf.close()

    t_fast = np.arange(0, 5, 0.001)
    t_slow = np.arange(0, 5, 0.1)
    mdf = MDF(version="4.10")
    mdf.append(Signal(np.sin(2 * np.pi * 2 * t_fast), t_fast, name="fast", unit="V"), comment="fast group")
    mdf.append(Signal(np.linspace(0, 100, t_slow.size), t_slow, name="slow", unit="%"), comment="slow group")
    mdf.save(os.path.join(OUT, "multigroup.mf4"), overwrite=True)
    mdf.close()

    mdf = MDF(version="4.10")
    mdf.append(signals, comment="compressed")
    mdf.save(
        os.path.join(OUT, "compressed.mf4"),
        overwrite=True,
        compression=CompressionAlgorithm.TRANSPOSED_DEFLATE,
    )
    mdf.close()

    print("mf4 fixtures written to", OUT)


if __name__ == "__main__":
    sys.exit(main())