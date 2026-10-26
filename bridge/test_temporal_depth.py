import unittest

import numpy as np

from temporal_depth import TemporalDepthFilter


class TemporalDepthTests(unittest.TestCase):
    def setUp(self):
        self.rgb = np.full((64, 96, 3), 80, np.uint8)
        self.depth = np.full((64, 96), 700, np.uint16)

    def test_static_noise_decreases_without_modifying_input(self):
        filter_ = TemporalDepthFilter()
        raw, filtered = [], []
        for i in range(60):
            depth = self.depth + np.uint16(10 if i % 2 else 0)
            original = depth.copy()
            output, _ = filter_.update(depth, self.rgb, i/30)
            np.testing.assert_array_equal(depth, original)
            raw.append(depth[32, 48])
            filtered.append(output[32, 48])
        self.assertLess(np.std(filtered[10:]), np.std(raw[10:]) * .4)

    def test_rgb_motion_updates_immediately(self):
        filter_ = TemporalDepthFilter()
        filter_.update(self.depth, self.rgb, 0)
        changed = self.rgb.copy()
        changed[20:45, 30:65] = 160
        current = self.depth.copy()
        current[20:45, 30:65] = 680
        output, flags = filter_.update(current, changed, 1/30)
        self.assertTrue(flags['moving'][32,48])
        np.testing.assert_array_equal(output[20:45,30:65], current[20:45,30:65])

    def test_invalid_pixels_edges_and_large_depth_changes_do_not_blend(self):
        filter_ = TemporalDepthFilter()
        filter_.update(self.depth, self.rgb, 0)
        current = self.depth.copy()
        current[25:40,35:60] = 0
        output, _ = filter_.update(current, self.rgb, 1/30)
        np.testing.assert_array_equal(output == 0, current == 0)
        current[:] = 400
        output, _ = filter_.update(current, self.rgb, 2/30)
        np.testing.assert_array_equal(output, current)

    def test_episode_reset_seek_and_time_gap_discard_history(self):
        filter_ = TemporalDepthFilter()
        for time in [0, 1, .5]:
            output, flags = filter_.update(self.depth, self.rgb, time)
            self.assertTrue(flags['reset'])
            np.testing.assert_array_equal(output, self.depth)
        filter_.reset()
        _, flags = filter_.update(self.depth, self.rgb, 1)
        self.assertTrue(flags['reset'])

    def test_depth_boundary_is_protected_even_for_small_innovations(self):
        filter_ = TemporalDepthFilter()
        filter_.update(self.depth, self.rgb, 0)
        current = self.depth.copy()
        current[:,48:] = 750
        output, flags = filter_.update(current, self.rgb, 1/30)
        self.assertFalse(flags['eligible'][32,48])
        self.assertEqual(output[32,48], 750)


if __name__ == '__main__':
    unittest.main()
