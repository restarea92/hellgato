"""Stream Deck LCD screensavers preserve normal action images and touch caches."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'adapters/mirabox-python/src'))
from hellgato_mirabox.models.n4_pro.state import DisplayState


class StreamedLcdTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.now = 0
        self.device = Mock()
        self.device.set_key_image.return_value = 0
        self.state = DisplayState(self.device, self.root, clock=lambda: self.now, lcd_mode='stream-screensaver')

    def output(self, surface, color, size=(120, 120), region=None):
        self.state.output(surface, Image.new('RGB', size, color), region, lambda: None)

    def control(self, kind, **options):
        return self.state.control({'control': kind, **options}, lambda: None)

    def assert_red_screensaver_frame(self):
        data, *geometry = self.device.transport.set_background_frame_stream.call_args.args
        self.assertEqual(geometry, [800, 480, 0, 0])
        with Image.open(BytesIO(data)) as frame:
            red, green, blue = frame.getpixel((400, 240))
        self.assertGreater(red, 240)
        self.assertLess(green, 10)
        self.assertLess(blue, 10)

    def capture_keys(self):
        keys = {}
        def capture(index, path):
            with Image.open(path) as image:
                keys[index - 1] = image.copy()
            return 0
        self.device.set_key_image.side_effect = capture
        return keys

    def test_streamed_overlay_preserves_blue_action_and_green_touch_then_input_restores_them(self):
        keys = self.capture_keys()
        panels = {}
        def capture_panel(index, path):
            with Image.open(path) as image:
                panels[index] = image.copy()
            return 0
        self.device.set_seondscreen_image.side_effect = capture_panel
        self.output('key:0', 'blue')
        self.output('touch', 'green', (800, 100), (0, 0, 800, 100))
        key_writes = self.device.set_key_image.call_count
        panel_writes = self.device.set_seondscreen_image.call_count
        self.output('lcd', 'red', (800, 480))
        self.assertTrue(self.state.idle)
        self.assertTrue(self.state.state()['screensaverActive'])
        self.assert_red_screensaver_frame()
        self.assertEqual(self.device.set_key_image.call_count, key_writes)
        self.assertEqual(self.device.set_seondscreen_image.call_count, panel_writes)
        self.assertEqual(self.state.keys[0].getpixel((60, 60)), (0, 0, 255))
        self.assertEqual(self.state.background.getpixel((60, 60)), (0, 0, 0))
        self.assertEqual(self.state.strip.getpixel((60, 60)), (0, 128, 0))
        self.assertEqual((self.state.display_observations()['keyCacheCount'],
                          self.state.display_observations()['keyCacheClears']), (1, 0))
        self.now = 2
        self.state.notify_input(self.now, True, lambda: None)
        self.assertFalse(self.state.idle)
        self.assertFalse(self.state.state()['screensaverActive'])
        self.assertEqual(keys[0].getpixel((60, 60)), (0, 0, 255))
        self.assertEqual(panels[11].getpixel((60, 60)), (0, 128, 0))
        self.assertEqual(self.state.display_observations()['keys'][0]['lastWriter'], 'restore')

    def test_updates_while_overlay_is_idle_are_cached_and_host_clear_restores_latest_images(self):
        keys = self.capture_keys()
        self.output('key:2', 'blue')
        self.output('lcd', 'black', (800, 480))
        writes = self.device.set_key_image.call_count
        self.output('key:2', 'yellow')
        self.output('touch', 'blue', (20, 10), (199, 5, 20, 10))
        self.assertEqual(self.device.set_key_image.call_count, writes)
        result = self.control('clear')
        self.assertEqual(result, {'normalStateEffect': 'background-only'})
        self.assertFalse(self.state.idle)
        self.assertEqual(keys[2].getpixel((60, 60)), (255, 255, 0))
        self.assertEqual(self.state.strip.getpixel((200, 6)), (0, 0, 255))
        self.assertEqual(self.state.display_observations()['keyCacheClears'], 0)

    def test_late_stream_frame_after_input_wake_is_ignored_until_host_fade_finishes(self):
        keys = self.capture_keys()
        self.output('key:0', 'blue')
        self.output('lcd', 'red', (800, 480))
        self.state.notify_input(self.now, True, lambda: None)
        writes = self.device.set_key_image.call_count
        frames = self.device.transport.set_background_frame_stream.call_count
        self.now = .2
        self.output('lcd', 'black', (800, 480))
        self.assertFalse(self.state.idle)
        self.assertEqual(self.device.set_key_image.call_count, writes)
        self.assertEqual(self.device.transport.set_background_frame_stream.call_count, frames)
        self.assertEqual(keys[0].getpixel((60, 60)), (0, 0, 255))
        self.now = .4
        self.output('lcd', 'red', (800, 480))
        self.assertTrue(self.state.idle)
        self.assertEqual(self.device.set_key_image.call_count, writes)
        self.assertEqual(self.device.transport.set_background_frame_stream.call_count, frames + 1)
        self.assert_red_screensaver_frame()

    def test_full_fill_replaces_normal_caches_and_key_fill_during_stream_is_restored_on_wake(self):
        keys = self.capture_keys()
        self.output('key:3', 'blue')
        self.output('lcd', 'red', (800, 480))
        self.control('fill', surfaceId='key:3', color=[255, 255, 0])
        self.control('wake')
        self.assertEqual(keys[3].getpixel((60, 60)), (255, 255, 0))
        self.now = 1
        self.output('lcd', 'black', (800, 480))
        result = self.control('fill', color=[0, 128, 0])
        self.assertEqual(result, {'normalStateEffect': 'replace-all'})
        self.assertFalse(self.state.idle)
        self.assertFalse(self.state.state()['screensaverActive'])
        self.assertEqual(self.state.keys, {})
        self.assertEqual(keys[3].getpixel((60, 60)), (0, 128, 0))
        self.assertEqual(self.state.background.getpixel((60, 60)), (0, 128, 0))
        self.assertEqual(self.state.strip.getpixel((60, 60)), (0, 128, 0))
        self.assertEqual(self.state.display_observations()['keyCacheClears'], 1)

    def test_reset_sleep_discards_stale_stream_and_new_frame_wakes_sleep_without_dropping_actions(self):
        keys = self.capture_keys()
        self.output('lcd', 'red', (800, 480))
        self.output('key:0', 'blue')
        self.control('brightness', value=0)
        self.assertTrue(self.state.sleeping)
        self.assertIsNone(self.state.streamed_screensaver)
        self.output('lcd', 'black', (800, 480))
        self.assertFalse(self.state.sleeping)
        self.device.wakeScreen.assert_called_once()
        self.control('wake')
        self.assertEqual(keys[0].getpixel((60, 60)), (0, 0, 255))

    def test_generic_lcd_output_retains_normal_full_frame_contract_and_mode_is_explicit(self):
        state = DisplayState(self.device, self.root)
        state.output('key:0', Image.new('RGB', (120, 120), 'blue'), None, lambda: None)
        state.output('lcd', Image.new('RGB', (800, 480), 'red'), None, lambda: None)
        self.assertFalse(state.idle)
        self.assertEqual(state.keys, {})
        self.assertEqual(state.background.getpixel((60, 60)), (255, 0, 0))
        with self.assertRaises(ValueError):
            DisplayState(self.device, self.root, lcd_mode='unknown')

    def test_later_screensaver_control_reuses_overlay_without_replacing_updated_normal_cache(self):
        keys = self.capture_keys()
        self.output('key:0', 'blue')
        self.output('lcd', 'red', (800, 480))
        self.control('wake')
        self.output('key:0', 'yellow')
        self.now = 1
        writes = self.device.set_key_image.call_count
        self.control('screensaver')
        self.assertTrue(self.state.stream_active)
        self.assert_red_screensaver_frame()
        self.assertEqual(self.device.set_key_image.call_count, writes)
        self.assertEqual(self.state.keys[0].getpixel((60, 60)), (255, 255, 0))
        self.control('wake')
        self.assertEqual(keys[0].getpixel((60, 60)), (255, 255, 0))
        self.assertEqual(self.state.display_observations()['keyCacheClears'], 0)

    def test_streamed_images_and_wake_restore_match_recorded_device_writes(self):
        # These digests pin the image bytes emitted by the v0.4.2 reference encoder.
        blue_key = 'b087267db09516ae7aec011b12c6868b52562ff9d3aa3e7a89c40d525d86a4ff'
        yellow_key = '32715549dc9fdb35c7723a2e307d7ff1bba3aeb9d69926cd541687e1521ec0ba'
        black_key = 'a3d4e894bf9176f566d03a699e44068e3b00e3f5da775d7cddefb00850651ec1'
        green_panel = '1827fdb92e34d31c6e80477a04f8f2b2f35c28b958ff9a6112ab54675977aa57'
        strip = ('6f2808eba4ef1687d22de12023a974d1be315547a29893f47249619d7e73d38c', 800, 130, 0, 0)
        red_lcd = ('5e2622845db71d1613a56cdee0ed071c32377db9ac454b6c14d2f895e5c79fb3', 800, 480, 0, 0)
        black_lcd = ('4826fdd71e07f4f870d3446d9bdb5dc27a2bfcda8c14f0544285221f1f980a57', 800, 480, 0, 0)
        for strip_mode in ('frame', 'panels'):
            with self.subTest(strip_mode=strip_mode):
                device = Mock()
                state = DisplayState(device, self.root, strip_mode=strip_mode,
                                     clock=lambda: self.now, lcd_mode='stream-screensaver')
                writes = []

                def capture(kind):
                    def record(index, path):
                        writes.append((kind, index, sha256(Path(path).read_bytes()).hexdigest()))
                        return 0
                    return record

                device.set_key_image.side_effect = capture('key')
                device.set_seondscreen_image.side_effect = capture('panel')
                for surface, color, size, region in (
                    ('key:0', 'blue', (120, 120), None),
                    ('touch', 'green', (800, 100), (0, 0, 800, 100)),
                    ('lcd', 'red', (800, 480), None),
                    ('key:0', 'yellow', (120, 120), None),
                ):
                    encoded = BytesIO()
                    Image.new('RGB', size, color).save(encoded, format='JPEG')
                    encoded.seek(0)
                    with Image.open(encoded) as image:
                        state.output(surface, image.convert('RGB'), region, lambda: None)
                state.notify_input(self.now, True, lambda: None)

                panels = [('panel', i, green_panel) for i in range(11, 15)] if strip_mode == 'panels' else []
                restored_keys = [('key', 1, yellow_key)] + [('key', i, black_key) for i in range(2, 11)]
                self.assertEqual(writes, [('key', 1, blue_key), *panels, *restored_keys, *panels])
                frames = []
                for call in device.transport.set_background_frame_stream.call_args_list:
                    data, *geometry = call.args
                    frames.append((sha256(data).hexdigest(), *geometry))
                self.assertEqual(frames, [strip, red_lcd, black_lcd, strip]
                                 if strip_mode == 'frame' else [red_lcd, black_lcd])


if __name__ == '__main__':
    unittest.main()
