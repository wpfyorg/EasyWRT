"""Exercise opt-in factory-image first-boot provisioning on isolated roots."""
from pathlib import Path
import os
import shutil
import stat
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
HELPER = ROOT / 'packaging/pilot/image-firstboot.sh'
STAGE = ROOT / 'packaging/pilot/image-stage.sh'
MARKER = ROOT / 'packaging/pilot/image-factory'
MARKER_TEXT = 'easywrt-image-factory-v1\n'
DONE_TEXT = 'done\n'
PENDING = "config onboarding 'onboarding'\n\toption state 'pending'\n"


class ImageFirstbootTest(unittest.TestCase):
    def make_root(self, *, marker=MARKER_TEXT, config=None, dirs=('etc/config',)):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name) / 'root'
        (root / 'etc').mkdir(parents=True, exist_ok=True)
        for directory in dirs:
            (root / directory).mkdir(parents=True, exist_ok=True)
        if marker is not None:
            (root / 'etc/easywrt-image-factory').write_text(marker)
        if config is not None:
            (root / 'etc/config/easywrt').write_text(config)
        env = os.environ.copy()
        env['EASYWRT_ROOT'] = str(root)
        env.pop('IPKG_INSTROOT', None)
        return root, env

    def run_helper(self, env):
        return subprocess.run(['/bin/sh', str(HELPER)], env=env,
                              capture_output=True, text=True)

    def config(self, root):
        return (root / 'etc/config/easywrt').read_text()

    def done(self, root):
        return (root / 'etc/easywrt-image-firstboot.done').exists()

    def test_marked_factory_first_boot_creates_pending_once(self):
        root, env = self.make_root()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config(root), PENDING)
        self.assertTrue(self.done(root))
        self.assertEqual((root / 'etc/easywrt-image-firstboot.done').read_text(),
                         DONE_TEXT)
        # No secrets or wizard fields beyond the non-secret pending state.
        self.assertNotIn('password', self.config(root).lower())
        self.assertNotIn('token', self.config(root).lower())
        self.assertEqual((root / 'etc/easywrt-image-factory').read_text(),
                         MARKER_TEXT)
        before = (root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)

    def test_absent_or_ambiguous_marker_does_nothing(self):
        for marker in (None, '', 'v1\n', 'easywrt-image-factory-v2\n'):
            with self.subTest(marker=marker):
                root, env = self.make_root(marker=marker)
                result = self.run_helper(env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((root / 'etc/config/easywrt').exists())
                self.assertFalse(self.done(root))

    def test_factory_default_config_gets_pending_without_losing_settings(self):
        config = "config update 'update'\n\toption auto '1'\n"
        root, env = self.make_root(config=config)
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        text = self.config(root)
        self.assertTrue(text.startswith(config))
        self.assertEqual(text.count("config onboarding 'onboarding'"), 1)
        self.assertIn("\toption state 'pending'", text)
        self.assertTrue(self.done(root))
        before = (root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)

    def test_restored_or_modified_config_is_preserved(self):
        cases = (
            "config update 'update'\n\toption auto '0'\n",
            "config update 'update'\n\toption auto '1'\n\toption extra 'keep'\n",
            "config system 'system'\n\toption hostname 'keep-me'\n",
            "config update 'update'\n\toption auto '1'\n\n# restored\n",
            "config onboarding 'onboarding'\n\toption state 'pending'\n",
            "config onboarding 'onboarding'\n\toption state 'in_progress'\n\toption step '4'\n",
            "config onboarding 'onboarding'\n\toption state 'complete'\n\toption mode 'single'\n",
            "config onboarding 'onboarding'\n\toption state 'skipped'\n",
            "config onboarding\n",
        )
        for config in cases:
            with self.subTest(config=config):
                root, env = self.make_root(config=config)
                before = (root / 'etc/config/easywrt').read_bytes()
                result = self.run_helper(env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)
                self.assertTrue(self.done(root))
                # Later boots keep the same bytes even if the marker remains.
                result = self.run_helper(env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)

    def test_restored_config_in_writable_overlay_blocks_pending(self):
        config = "config update 'update'\n\toption auto '1'\n"
        for overlay in ('overlay/upper/etc/config', 'overlay/etc/config'):
            with self.subTest(overlay=overlay):
                root, env = self.make_root(config=config)
                upper = root / overlay
                upper.mkdir(parents=True)
                (upper / 'easywrt').write_text(config)
                before = (root / 'etc/config/easywrt').read_bytes()
                result = self.run_helper(env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)
                self.assertTrue(self.done(root))

    def test_existing_trust_or_user_state_blocks_pending(self):
        for directory in ('etc/easywrt', 'etc/cortex', 'etc/easywrt-aps'):
            with self.subTest(directory=directory):
                root, env = self.make_root(dirs=('etc/config', directory))
                (root / directory / 'keep').write_text('state\n')
                result = self.run_helper(env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((root / 'etc/config/easywrt').exists())
                self.assertTrue(self.done(root))

    def test_retained_cortex_configs_block_pending(self):
        for name in ('cortex-latency', 'cortex-speedtest', 'cortex-chanai'):
            with self.subTest(name=name):
                root, env = self.make_root()
                (root / 'etc/config' / name).write_text('config settings\n')
                result = self.run_helper(env)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertFalse((root / 'etc/config/easywrt').exists())
                self.assertTrue(self.done(root))

    def test_only_unmodified_rom_addon_defaults_allow_first_boot(self):
        for case in ('factory', 'modified', 'restored'):
            with self.subTest(case=case):
                root, env = self.make_root(dirs=('etc/config', 'rom/etc/config', 'overlay/upper/etc/config'))
                config = root / 'etc/config/cortex-latency'
                config.write_text('config settings\\n')
                shutil.copy(config, root / 'rom/etc/config')
                if case == 'modified':
                    config.write_text('config settings other\\n')
                if case == 'restored':
                    shutil.copy(config, root / 'overlay/upper/etc/config')
                self.assertEqual(self.run_helper(env).returncode, 0)
                self.assertEqual((root / 'etc/config/easywrt').exists(), case == 'factory')

    def test_shipped_public_key_does_not_look_like_user_state(self):
        root, env = self.make_root(dirs=('etc/config', 'etc/easywrt'))
        (root / 'etc/easywrt/update.pub').write_text('key\n')
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config(root), PENDING)
        self.assertTrue(self.done(root))

    def test_double_dot_entry_is_user_state(self):
        root, env = self.make_root(dirs=('etc/config', 'etc/easywrt'))
        (root / 'etc/easywrt/..hidden').write_text('state\n')
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'etc/config/easywrt').exists())
        self.assertTrue(self.done(root))

    def test_interrupted_first_boot_reconciles_without_rewriting(self):
        # Crash after writing the pending config but before the done marker.
        root, env = self.make_root(config=PENDING)
        (root / 'etc/config/easywrt.easywrt-image.999').write_text('partial\n')
        before = (root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)
        self.assertTrue(self.done(root))
        self.assertEqual(self.config(root).count("config onboarding"), 1)

        # Crash before creating the config: the next boot retries once.
        root, env = self.make_root()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config(root), PENDING)

    def test_missing_config_dir_leaves_marker_unconsumed_for_retry(self):
        root, env = self.make_root(dirs=())
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.done(root))
        (root / 'etc/config').mkdir()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config(root), PENDING)
        self.assertTrue(self.done(root))

    def test_failed_config_write_leaves_marker_for_retry(self):
        root, env = self.make_root()
        config_dir = root / 'etc/config'
        config_dir.chmod(0o555)
        try:
            probe = config_dir / '.write-probe'
            try:
                probe.write_text('x')
            except OSError:
                pass
            else:
                probe.unlink()
                self.skipTest('runner can write through 0555 directory')
            result = self.run_helper(env)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertFalse((config_dir / 'easywrt').exists())
            self.assertFalse(self.done(root))
            self.assertEqual(list(config_dir.glob('easywrt.easywrt-image.*')), [])
        finally:
            config_dir.chmod(0o755)
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config(root), PENDING)
        self.assertTrue(self.done(root))

    def test_interrupted_done_marker_retries_without_rewriting(self):
        config = "config update 'update'\n\toption auto '1'\n"
        root, env = self.make_root(config=config)
        done_path = root / 'etc/easywrt-image-firstboot.done'
        done_path.mkdir()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.config(root).count("config onboarding"), 1)
        before = (root / 'etc/config/easywrt').read_bytes()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)
        done_path.rmdir()
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((root / 'etc/config/easywrt').read_bytes(), before)
        self.assertTrue(self.done(root))
        self.assertEqual(done_path.read_text(), DONE_TEXT)

    def test_offline_install_root_is_noop(self):
        root, env = self.make_root()
        env['IPKG_INSTROOT'] = str(root.parent / 'offline')
        result = self.run_helper(env)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse((root / 'etc/config/easywrt').exists())
        self.assertFalse(self.done(root))

    def test_stage_script_adds_marker_and_helper_only_when_called(self):
        with tempfile.TemporaryDirectory() as tmp:
            files = Path(tmp) / 'files'
            files.mkdir()
            (files / 'etc').mkdir()
            (files / 'etc/existing').write_text('keep\n')
            subprocess.run(['/bin/sh', str(STAGE), str(files)], check=True)
            self.assertEqual((files / 'etc/easywrt-image-factory').read_text(),
                             MARKER_TEXT)
            helper = files / 'usr/libexec/easywrt-image-firstboot'
            self.assertEqual(helper.read_bytes(), HELPER.read_bytes())
            self.assertEqual(stat.S_IMODE(helper.stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE(
                (files / 'etc/easywrt-image-factory').stat().st_mode), 0o644)
            self.assertEqual((files / 'etc/existing').read_text(), 'keep\n')

    def test_overlay_defaults_invokes_installed_helper_when_present(self):
        text = (ROOT / 'overlay/etc/uci-defaults/99-easywrt').read_text()
        self.assertIn('/usr/libexec/easywrt-image-firstboot', text)
        # Default image has no helper, so the guard is inert.
        self.assertIn('[ -x /usr/libexec/easywrt-image-firstboot ]', text)

    def test_imagebuilder_opt_in_is_explicit_and_default_unchanged(self):
        script = (ROOT / 'packaging/imagebuilder.sh').read_text()
        self.assertIn('--pilot', script)
        self.assertIn('EASYWRT_PILOT_IMAGE', script)
        self.assertIn('image-stage.sh', script)

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            root = base / 'repo'
            (root / 'packaging/pilot').mkdir(parents=True)
            (root / 'dist').mkdir()
            shutil.copy(ROOT / 'packaging/imagebuilder.sh',
                        root / 'packaging/imagebuilder.sh')
            for name in ('image-stage.sh', 'image-factory', 'image-firstboot.sh'):
                shutil.copy(ROOT / 'packaging/pilot' / name,
                            root / 'packaging/pilot' / name)
            source = base / 'source'
            (source / 'etc').mkdir(parents=True)
            (source / 'etc/example').write_text('overlay\n')
            with tarfile.open(root / 'dist/easywrt-files.tar.gz', 'w:gz') as archive:
                archive.add(source / 'etc/example', arcname='etc/example')

            bin_dir = base / 'bin'
            bin_dir.mkdir()
            log = base / 'log'
            log.mkdir()

            def stub(name, body):
                path = bin_dir / name
                path.write_text('#!/bin/sh\n' + body)
                os.chmod(path, 0o755)

            stub('uname', 'echo "Linux x86_64"\n')
            stub('id', 'echo 1000\n')
            stub('curl', 'while [ "$#" -gt 0 ]; do [ "$1" = -o ] && { : > "$2"; shift; }; shift; done\n')
            stub('sha256sum', 'cat >/dev/null\n')
            real_tar = shutil.which('tar')
            stub('tar',
                 'if [ "$1" = "--zstd" ]; then exit 0; fi\n'
                 f'exec "{real_tar}" "$@"\n')
            stub('make',
                 'if [ "$1" = info ]; then echo "jiorouter_ax6000-jidu6j01: test"; exit 0; fi\n'
                 'for arg in "$@"; do case "$arg" in FILES=*) files=${arg#FILES=};; esac; done\n'
                 'mkdir -p bin/targets/mediatek/filogic\n'
                 'cp -R "$files" "$TEST_LOG/files.$(basename "$PWD")"\n'
                 'echo image > bin/targets/mediatek/filogic/test.bin\n')
            env = os.environ.copy()
            env['PATH'] = f'{bin_dir}:{env["PATH"]}'
            env['TEST_LOG'] = str(log)
            env.pop('EASYWRT_PILOT_IMAGE', None)

            result = subprocess.run(['/bin/sh', str(root / 'packaging/imagebuilder.sh')],
                                    env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            default_files = next(log.glob('files.*'))
            self.assertTrue((default_files / 'etc/example').exists())
            self.assertFalse((default_files / 'etc/easywrt-image-factory').exists())
            self.assertFalse((default_files / 'usr/libexec/easywrt-image-firstboot').exists())

            for path in log.glob('files.*'):
                shutil.rmtree(path)
            result = subprocess.run(
                ['/bin/sh', str(root / 'packaging/imagebuilder.sh'), '--pilot'],
                env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            pilot_files = next(log.glob('files.*'))
            self.assertTrue((pilot_files / 'etc/example').exists())
            self.assertEqual(
                (pilot_files / 'etc/easywrt-image-factory').read_text(),
                MARKER_TEXT)
            self.assertTrue(
                (pilot_files / 'usr/libexec/easywrt-image-firstboot').is_file())


if __name__ == '__main__':
    unittest.main()
