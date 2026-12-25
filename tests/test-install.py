# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise the release installer in a private settings session, with root actions mocked."""
import configparser
import hashlib
import io
import json
import os
import pathlib
import platform
import subprocess
import sys
import tarfile
import tempfile

UUID = 'lux-capacitor@extensions'
assert os.geteuid() != 0, 'Run as a normal user (or runuser -u nobody in a container)'
artifact = pathlib.Path(sys.argv[1]).resolve()
payload = artifact.read_bytes().split(b'__LUX_CAPACITOR_PAYLOAD__\n', 1)[1]

with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as archive:
        archive.extractall(root, filter='data')
    source = root / 'Lux-Capacitor'
    for line in (source / 'SHA256SUMS').read_text().splitlines():
        digest, name = line.split('  ', 1)
        assert hashlib.sha256((source / name).read_bytes()).hexdigest() == digest
    recovery = configparser.ConfigParser()
    recovery.read(source / 'systemd/50-lux-capacitor-restart.conf')
    assert recovery.get('Service', 'Restart', fallback=None) == 'on-failure', 'Missing sensor crash recovery in installer'
    assert recovery.get('Service', 'RestartSec') == '5s', 'Missing delay between sensor restarts'
    commands = root / 'bin'
    commands.mkdir()
    log = root / 'commands.log'
    stubs = {
        'gnome-shell': '#!/bin/sh\n[ -n "$TEST_SHELL_VERSION" ] || exit 127\nprintf "GNOME Shell %s\\n" "$TEST_SHELL_VERSION"\n',
        'plasmashell': '''#!/bin/sh
[ -n "$TEST_PLASMA_VERSION" ] || exit 127
[ "${QT_QPA_PLATFORM:-}" != offscreen ] || exit 1
printf 'plasmashell %s\\n' "$TEST_PLASMA_VERSION"
''',
        'gnome-extensions': '#!/bin/sh\nprintf "extensions %s\\n" "$*" >> "$TEST_COMMAND_LOG"\n',
        'systemctl': '#!/bin/sh\nprintf "systemctl %s\\n" "$*" >> "$TEST_COMMAND_LOG"\n[ "$1" = --user ]\n',
        'rpm': '''#!/bin/sh
printf 'rpm %s\n' "$*" >> "$TEST_COMMAND_LOG"
[ "$1" = -q ] && [ "$#" = 2 ] || exit 2
case " $TEST_MISSING_RPMS " in *" $2 "*) exit 1 ;; esac
''',
        'rpm-ostree': '#!/bin/sh\n[ "$1" = install ] && [ "$#" -gt 1 ]\n',
        'sudo': '''#!/bin/sh
printf 'sudo %s\n' "$*" >> "$TEST_COMMAND_LOG"
case "$1" in
    apt-get|dnf|pacman|zypper) exit 0 ;;
    rpm-ostree) exec "$@" ;;
    bash) case "$2" in */scripts/install-resume-hook.sh) exit 0 ;; esac ;;
    sh) exit 0 ;;
esac
echo 'Unexpected privileged command' >&2
exit 1
''',
    }
    for name, script in stubs.items():
        p = commands / name
        p.write_text(script)
        p.chmod(0o755)

    def session_env(directory):
        runtime = directory / 'run'
        runtime.mkdir(mode=0o700, parents=True, exist_ok=True)
        env = dict(os.environ, PATH=str(commands) + ':' + os.environ['PATH'],
                   HOME=str(directory / 'home'), XDG_DATA_HOME=str(directory / 'data'),
                   XDG_STATE_HOME=str(directory / 'state'), XDG_CONFIG_HOME=str(directory / 'config'),
                   XDG_CACHE_HOME=str(directory / 'cache'), XDG_RUNTIME_DIR=str(runtime), XDG_CURRENT_DESKTOP='',
                   GSETTINGS_BACKEND='keyfile', TEST_COMMAND_LOG=str(log),
                   LUX_OSTREE_BOOTED=str(runtime / 'ostree-booted'))
        for name in ('DBUS_SESSION_BUS_ADDRESS', 'DCONF_PROFILE', 'GSETTINGS_SCHEMA_DIR',
                     'QT_QPA_PLATFORM', 'LUX_OS_RELEASE', 'DESKTOP_SESSION'):
            env.pop(name, None)
        return env

    env = session_env(root)

    def install(version='50.0', plasma='', *, directory=root, release=None, missing=(), answer='y',
                private_session=True, desktop=''):
        install_env = dict(session_env(directory), TEST_SHELL_VERSION=version, TEST_PLASMA_VERSION=plasma,
                           TEST_MISSING_RPMS=' '.join(missing), XDG_CURRENT_DESKTOP=desktop,
                           LUX_SESSIONS_DIR=str(directory / 'no-xsessions'),
                           LUX_WAYLAND_SESSIONS_DIR=str(directory / 'no-wayland-sessions'))
        if release is not None:
            install_env['LUX_OS_RELEASE'] = str(release)
        command = ['bash', str(source / 'install.sh')]
        if private_session:
            command = ['dbus-run-session', '--', *command]
        return subprocess.run(command, input=answer + '\n', text=True, capture_output=True,
                              env=install_env, timeout=90)

    def settings(code):
        prelude = f'''from gi.repository import Gio
import json
schema_source = Gio.SettingsSchemaSource.new_from_directory({str(source / UUID / 'schemas')!r}, Gio.SettingsSchemaSource.get_default(), False)
brightness = Gio.Settings.new_full(schema_source.lookup('org.gnome.shell.extensions.lux-capacitor', False), None, None)
shell = Gio.Settings.new('org.gnome.shell')
media = Gio.Settings.new('org.gnome.settings-daemon.plugins.media-keys')
earlier = Gio.Settings.new_full(schema_source.lookup('org.gnome.shell.extensions.lux-capacitor.keys', False), None, '/org/gnome/shell/extensions/adaptive-brightness/')
'''
        p = subprocess.run(['dbus-run-session', '--', 'python3', '-c', prelude + code],
                           env=env, text=True, capture_output=True, check=True, timeout=20)
        return p.stdout.strip()

    # Read each reference family's lists independently of the os-release supplied to the installer.
    def package_groups(distro_id):
        script = 'source "$1"; printf "%s\\n" "${common[*]}" "${gnome[*]}" "${service[*]}"'
        return subprocess.check_output(['bash', '-ec', script, 'bash', str(source / 'scripts/packages.sh')],
                                       env=dict(env, ID=distro_id, ID_LIKE=''), text=True).splitlines()

    for distro_id, webcam_packages in {
        'debian': 'v4l-utils gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good',
        'fedora': 'v4l-utils gstreamer1 gstreamer1-plugins-base gstreamer1-plugins-good',
        'arch': 'v4l-utils gstreamer gst-plugins-base gst-plugins-good',
        'opensuse-tumbleweed': 'v4l-utils gstreamer gstreamer-utils gstreamer-plugins-base gstreamer-plugins-good',
    }.items():
        common = package_groups(distro_id)[0]
        assert set(webcam_packages.split()) <= set(common.split()), distro_id

    release = root / 'os-release'
    release.write_text('ID=bazzite\nID_LIKE="fedora"\n')
    common, gnome_packages, service_packages = package_groups('fedora')
    required = (common + ' ' + service_packages).split()
    result = install('', '6.6', directory=root / 'bazzite', release=release, private_session=False)
    assert result.returncode == 0, result.stdout + result.stderr
    assert f"sudo dnf install -y {' '.join(required)}" in log.read_text().splitlines()
    print('PASS: non-atomic Bazzite selects the Fedora service package list and dnf')

    atomic = root / 'atomic'
    marker = pathlib.Path(session_env(atomic)['LUX_OSTREE_BOOTED'])
    marker.touch()
    atomic_install = dict(directory=atomic, release=release, private_session=False)
    both_desktops = (common + ' ' + gnome_packages + ' ' + service_packages).split()
    missing = ('gjs', 'gnome-settings-daemon', 'libadwaita')
    for answer in ('n', 'y'):
        log.write_text('')
        result = install('51.0', '6.6', **atomic_install, missing=missing, answer=answer)
        assert result.returncode == 0, result.stdout + result.stderr
        assert f"Missing packages: {' '.join(missing)}" in result.stdout
        expected = [f'rpm -q {package}' for package in both_desktops]
        if answer == 'y':
            expected.append(f"sudo rpm-ostree install {' '.join(missing)}")
            assert 'reboot' in result.stdout.lower() and 'run the installer again' in result.stdout.lower()
        assert log.read_text().splitlines() == expected, log.read_text()
        assert not any((atomic / name).exists() for name in ('data', 'state', 'config', 'home'))
    print('PASS: atomic Bazzite layers only missing RPMs after confirmation and exits before setup')

    log.write_text('')
    result = install('', '6.6', **atomic_install)
    assert result.returncode == 0, result.stdout + result.stderr
    lines = log.read_text().splitlines()
    assert [line for line in lines if line.startswith('rpm ')] == [f'rpm -q {package}' for package in required]
    assert [line for line in lines if line.startswith('sudo ')] == [f'sudo bash {source}/scripts/install-resume-hook.sh --atomic']
    assert (atomic / 'data/lux-capacitor/schemas/gschemas.compiled').is_file()
    assert 'printf "%%s"' in (atomic / 'config/systemd/user/lux-capacitor.service').read_text()
    assert (atomic / 'config/autostart/lux-capacitor-autostart.desktop').is_file()
    assert 'systemctl --user enable lux-capacitor.service' in lines
    print('PASS: atomic Bazzite with all RPMs installed runs service setup and passes --atomic through sudo')

    # Run the bundled privileged installer with its system paths redirected into the fixture.
    system_root = root / 'recovery'
    etc = system_root / 'etc'
    hook = etc / 'lux-capacitor/90-restart-iio-sensor-proxy'
    unit = etc / 'systemd/system/lux-capacitor-resume.service'
    dropin = unit.parent / 'iio-sensor-proxy.service.d/50-lux-capacitor-restart.conf'
    hook.parent.mkdir(parents=True)
    hook.write_text('previous hook\n')
    hook.chmod(0o755)
    hook_installer = source / 'scripts/test-install-resume-hook.sh'
    script = (source / 'scripts/install-resume-hook.sh').read_text()
    hook_installer.write_text(script.replace('(( EUID != 0 ))', 'false')
                              .replace('/etc/', '"$TEST_ROOT"/etc/').replace('/usr/lib/', '"$TEST_ROOT"/usr/lib/'))
    for name in ('systemctl', 'restorecon'):
        stub = system_root / name
        stub.write_text(f'#!/bin/sh\necho "{name} $*" >> "$TEST_COMMAND_LOG"\n')
        stub.chmod(0o755)
    log.write_text('')
    subprocess.run(['bash', hook_installer, '--atomic'], check=True,
                   env=dict(env, PATH=f"{system_root}:{env['PATH']}", TEST_ROOT=str(system_root)))
    assert not (system_root / 'usr').exists()
    for path in (hook, unit, dropin):
        assert path.read_bytes() == (source / 'systemd' / path.name).read_bytes()
    assert os.access(hook, os.X_OK)
    backup, = hook.parent.glob(hook.name + '.backup-*')
    assert backup.read_text() == 'previous hook\n' and not os.access(backup, os.X_OK)
    assert log.read_text().splitlines() == [
        'systemctl cat iio-sensor-proxy.service', f'restorecon {hook} {dropin} {unit}',
        'systemctl daemon-reload', 'systemctl enable lux-capacitor-resume.service',
        'systemctl restart iio-sensor-proxy.service', 'systemctl is-active iio-sensor-proxy.service',
    ]
    resume = configparser.ConfigParser()
    resume.read(unit)
    targets = {'suspend.target', 'hibernate.target', 'hybrid-sleep.target', 'suspend-then-hibernate.target'}
    assert set(resume['Unit']['After'].split()) == set(resume['Install']['WantedBy'].split()) == targets
    assert resume['Service']['Type'] == 'oneshot'
    assert resume['Service']['ExecStart'] == '/etc/lux-capacitor/90-restart-iio-sensor-proxy post resume'
    print('PASS: atomic recovery installs under /etc, backs up the hook and enables all four resume targets')

    # Verify sensorless laptops (where iio-sensor-proxy is inactive) still finish hook installation.
    inactive_ctl = system_root / 'systemctl'
    inactive_ctl.write_text('#!/bin/sh\necho "systemctl $*" >> "$TEST_COMMAND_LOG"\n[ "$1" != is-active ] || exit 3\n')
    inactive_ctl.chmod(0o755)
    res_inactive = subprocess.run(['bash', hook_installer, '--atomic'], check=True, capture_output=True, text=True,
                                  env=dict(env, PATH=f"{system_root}:{env['PATH']}", TEST_ROOT=str(system_root)))
    assert 'No active IIO sensor service' in res_inactive.stdout, res_inactive.stdout
    print('PASS: resume hook installation succeeds even when iio-sensor-proxy is inactive (no hardware sensor)')

    log.unlink()
    for desktop_name in ('X-Cinnamon', 'XFCE', 'Budgie:GNOME'):
        d = root / f'other-{desktop_name.replace(":", "-")}'
        other_res = install('', '', directory=d, desktop=desktop_name, private_session=False)
        assert other_res.returncode == 0, other_res.stdout + other_res.stderr
        assert (d / 'data/lux-capacitor/daemon.js').is_file()
        assert (d / 'config/autostart/lux-capacitor-autostart.desktop').is_file()
        assert 'NotShowIn=GNOME;' not in (d / 'data/applications/lux-capacitor-settings.desktop').read_text()
    print('PASS: Cinnamon, Xfce, and Budgie install the background service and autostart entry')

    for older_gnome in ('46.0', '49.0'):
        d = root / f'gnome-{older_gnome}'
        res = install(older_gnome, '', directory=d, private_session=False)
        assert res.returncode == 0, res.stdout + res.stderr
        assert (d / 'data/lux-capacitor/daemon.js').is_file()
        assert 'NotShowIn=GNOME;' not in (d / 'data/applications/lux-capacitor-settings.desktop').read_text()
    print('PASS: GNOME 46 and 49 install the service with a visible settings launcher')

    log.unlink()
    rejected = install('', '')
    assert rejected.returncode != 0 and 'No graphical desktop' in rejected.stdout, rejected.stdout + rejected.stderr
    assert not log.exists()
    assert not any((root / name).exists() for name in ('data', 'state', 'config', 'home'))
    release.write_text('ID=unsupported\nID_LIKE="notdebian archlinux"\n')
    rejected = install(release=release)
    assert rejected.returncode != 0 and 'unsupported' in rejected.stdout, rejected.stdout + rejected.stderr
    assert not log.exists() and not any((root / name).exists() for name in ('data', 'state', 'config', 'home'))
    print('PASS: missing desktop and unsupported distro are rejected before installation')
    fresh = install()
    assert fresh.returncode == 0, fresh.stdout + fresh.stderr
    target = root / 'data/gnome-shell/extensions' / UUID
    assert (target / 'schemas/gschemas.compiled').exists()
    for name in ('extension.js', 'keyboardController.js', 'brightnessModel.js', 'prefs.js', 'metadata.json'):
        assert (target / name).read_bytes() == (source / UUID / name).read_bytes()
    state = json.loads(settings("print(json.dumps([brightness.get_boolean('enabled'), brightness.get_boolean('keyboard-auto-enabled'), shell.get_strv('enabled-extensions')]))"))
    assert state[:2] == [True, True] and UUID in state[2], state
    distro = platform.freedesktop_os_release()
    distro_ids = [distro['ID'], *distro.get('ID_LIKE', '').split()]
    managers = {'ubuntu': 'apt-get install', 'debian': 'apt-get install', 'fedora': 'dnf install',
                'arch': 'pacman -S', 'suse': 'zypper --non-interactive install'}
    expected = next(managers['suse' if name.startswith('opensuse') else name] for name in distro_ids
                    if name in managers or name.startswith('opensuse'))
    assert expected in log.read_text(), 'Wrong distribution package-manager path'
    print('PASS: fresh release install copies files, compiles schema, enables both Auto settings, and selects the distribution package manager')

    settings("brightness.set_boolean('enabled', False)\nbrightness.set_boolean('keyboard-auto-enabled', False)\nbrightness.set_string('anchors', '[{\"lux\":40,\"brightness\":0.7}]')\nGio.Settings.sync()\n")
    (target / 'extension.js').write_text('// previous extension\n')
    upgraded = install()
    assert upgraded.returncode == 0, upgraded.stdout + upgraded.stderr
    state = json.loads(settings("print(json.dumps([brightness.get_boolean('enabled'), brightness.get_boolean('keyboard-auto-enabled'), brightness.get_string('anchors')]))"))
    assert state == [False, False, '[{"lux":40,"brightness":0.7}]'], state
    backups = list((root / 'state/lux-capacitor').glob('*/extension/extension.js'))
    assert any(p.read_text() == '// previous extension\n' for p in backups), 'Previous extension was not backed up'
    assert (target / 'extension.js').read_bytes() == (source / UUID / 'extension.js').read_bytes()
    print('PASS: upgrade preserves manual settings and calibration and backs up the previous extension')

    # Earlier releases used other extension IDs; upgrading must replace both.
    legacy_uuids = ['adaptive-brightness-v2@codex.local', 'lux-capacitor@ierick17.github.io']
    legacies = [root / 'data/gnome-shell/extensions' / name for name in legacy_uuids]
    for legacy in legacies:
        legacy.mkdir(parents=True)
        (legacy / 'extension.js').write_text(f'// {legacy.name}\n')
    settings(f"shell.set_strv('enabled-extensions', {legacy_uuids + ['other@example.com']!r})\nGio.Settings.sync()\n")
    migrated = install()
    assert migrated.returncode == 0, migrated.stdout + migrated.stderr
    assert not any(legacy.exists() for legacy in legacies), 'A previous extension ID was left installed'
    enabled = json.loads(settings("print(json.dumps(shell.get_strv('enabled-extensions')))"))
    assert not set(legacy_uuids) & set(enabled) and UUID in enabled and 'other@example.com' in enabled, enabled
    state = json.loads(settings("print(json.dumps(brightness.get_string('anchors')))"))
    assert state == '[{"lux":40,"brightness":0.7}]', 'Settings were lost when the extension ID changed'
    for name in legacy_uuids:
        backups = list((root / 'state/lux-capacitor').glob(f'*/legacy-extension-{name}/extension.js'))
        assert any(p.read_text() == f'// {name}\n' for p in backups), f'{name} was not backed up'
    print('PASS: upgrade from both previous extension IDs removes them, keeps settings, and backs them up')

    # Releases up to 0.2.5 stored settings and backups under the earlier name.
    settings("brightness.reset('anchors')\nbrightness.set_int('keyboard-dark-lux', 30)\n"
             "earlier.set_string('anchors', '[{\"lux\":5,\"brightness\":0.2}]')\nearlier.set_int('keyboard-dark-lux', 50)\n"
             "earlier.set_boolean('dim-on-battery', True)\nGio.Settings.sync()\n")
    (root / 'state/lux-capacitor').rename(root / 'state/adaptive-brightness')
    renamed = install()
    assert renamed.returncode == 0, renamed.stdout + renamed.stderr
    state = json.loads(settings("print(json.dumps([brightness.get_string('anchors'), brightness.get_int('keyboard-dark-lux'), brightness.get_boolean('dim-on-battery'), [k for k in ('anchors', 'keyboard-dark-lux', 'dim-on-battery') if earlier.get_user_value(k) is not None]]))"))
    assert state == ['[{"lux":5,"brightness":0.2}]', 30, True, []], state
    assert not (root / 'state/adaptive-brightness').exists() and \
        list((root / 'state/lux-capacitor').glob('*/legacy-extension-*')), 'Earlier backups were not moved'
    settings("brightness.set_string('anchors', '[{\"lux\":40,\"brightness\":0.7}]')\nGio.Settings.sync()\n")
    print('PASS: settings and backups stored under the earlier name move to the current one, and newer values win')

    settings("shell.set_boolean('disable-user-extensions', False)\nGio.Settings.sync()")
    log.write_text('')
    gnome51 = install('51.0')
    assert gnome51.returncode == 0, gnome51.stdout + gnome51.stderr
    assert (target / 'extension.js').read_bytes() == (source / UUID / 'extension.js').read_bytes()
    state = json.loads(settings("print(json.dumps(brightness.get_string('anchors')))"))
    assert state == '[{"lux":40,"brightness":0.7}]', 'GNOME 51 install lost settings'
    assert settings("print(shell.get_boolean('disable-user-extensions'))") == 'False'
    assert f'extensions enable {UUID}' in log.read_text(), 'Active extensions did not get live activation'
    print('PASS: GNOME 51 install succeeds and keeps settings')
    # Someone who turned off all user extensions can choose when to activate them.
    settings("shell.set_boolean('disable-user-extensions', True)\nshell.set_strv('enabled-extensions', ['other@example.com'])\nGio.Settings.sync()")
    log.write_text('')
    paused = install()
    assert paused.returncode == 0, paused.stdout + paused.stderr
    state = json.loads(settings("print(json.dumps([shell.get_boolean('disable-user-extensions'), shell.get_strv('enabled-extensions')]))"))
    assert state == [True, ['other@example.com', UUID]], 'Installer overrode the master switch or lost an extension'
    assert f'extensions enable {UUID}' not in log.read_text(), 'Installer requested live activation while extensions were off'
    assert 'turn on' in paused.stdout.lower() and 'extensions app' in paused.stdout.lower(), 'Missing activation instructions'
    print('PASS: installation preserves the disabled master switch and explains how to activate later')

    packages = {
        'apt': ('apt-get install -y', package_groups('debian')),
        'dnf': ('dnf install -y', package_groups('fedora')),
        'pacman': ('pacman -S --needed --noconfirm', package_groups('arch')),
        'zypper': ('zypper --non-interactive install', package_groups('opensuse-tumbleweed')),
    }
    cases = [
        # ID, ID_LIKE, package manager, GNOME Shell, Plasma, expected desktop(s)
        ('ubuntu', 'debian', 'apt', '50.0', '', 'gnome'),
        ('debian', '', 'apt', '', '6.6.7', 'kde'),
        ('fedora', '', 'dnf', '51.0', '6.2', 'both'),
        ('arch', '', 'pacman', '50.0', '6.10', 'both'),
        ('opensuse-tumbleweed', '', 'zypper', '51.0', '6.6', 'both'),
        ('opensuse-leap', '', 'zypper', '', '6.6', 'kde'),
        ('linuxmint', 'ubuntu debian', 'apt', '50.0', '6.6', 'both'),
        ('endeavouros', 'arch', 'pacman', '49.0', '6.6', 'kde'),
        ('geckolinux', 'opensuse suse', 'zypper', '51.0', '6.1', 'gnome'),
    ]
    for distro_id, like, manager, version, plasma, desktops in cases:
        directory = root / distro_id
        release.write_text(f'ID={distro_id}\nID_LIKE="{like}"\n')
        log.write_text('')
        result = install(version, plasma, directory=directory, release=release)
        assert result.returncode == 0, result.stdout + result.stderr
        lines = log.read_text().splitlines()
        gnome = desktops in ('gnome', 'both')
        kde = desktops in ('kde', 'both')
        command, (common, gnome_packages, kde_packages) = packages[manager]
        requested = [common]
        if gnome:
            requested.append(gnome_packages)
        if kde:
            requested.append(kde_packages)
        expected = ['sudo apt-get update'] if manager == 'apt' else []
        expected.append(f"sudo {command} {' '.join(requested)}")
        assert [s for s in lines if s.startswith('sudo ') and not s.startswith('sudo bash ')] == expected, lines

        extension = directory / 'data/gnome-shell/extensions' / UUID
        share = directory / 'data'
        assert (extension / 'schemas/gschemas.compiled').exists() == gnome
        if not gnome:
            assert not any(s.startswith('extensions ') for s in lines), lines
        assert (share / 'lux-capacitor/schemas/gschemas.compiled').exists() == kde
        assert (share / 'lux-capacitor/daemon.js').exists() == kde
        assert (directory / 'config/systemd/user/lux-capacitor.service').exists() == kde
        assert (directory / 'config/autostart/lux-capacitor-autostart.desktop').exists() == kde
        launcher = share / 'applications/lux-capacitor-settings.desktop'
        assert launcher.exists() == kde
        if kde:
            assert str(share / 'lux-capacitor/settingsApp.js') in launcher.read_text()
            assert ('NotShowIn=GNOME;' in launcher.read_text()) == gnome
            assert 'systemctl --user enable lux-capacitor.service' in lines, lines
        if gnome and kde:
            assert result.stdout.index('Installed extension') < result.stdout.index('Installed the Lux Capacitor background service')
        print(f'PASS: {distro_id} requests the expected {manager} packages and installs the selected desktops')

    # Verify --uninstall removes both GNOME extension and background service files cleanly.
    uninstall_dir = root / 'fedora'
    uninstall_res = subprocess.run(
        ['bash', str(source / 'install.sh'), '--uninstall'],
        input='y\n', text=True, capture_output=True,
        env=session_env(uninstall_dir), timeout=30)
    assert uninstall_res.returncode == 0, uninstall_res.stdout + uninstall_res.stderr
    assert not (uninstall_dir / 'data/gnome-shell/extensions' / UUID).exists()
    assert not (uninstall_dir / 'data/lux-capacitor').exists()
    assert not (uninstall_dir / 'config/systemd/user/lux-capacitor.service').exists()
    assert not (uninstall_dir / 'config/autostart/lux-capacitor-autostart.desktop').exists()
    assert not (uninstall_dir / 'data/applications/lux-capacitor-settings.desktop').exists()
    print('PASS: --uninstall removes extension, background service, autostart, and settings launcher')
    print('NOTE: package installation, the privileged sleep hook and live desktop activation were mocked.')
