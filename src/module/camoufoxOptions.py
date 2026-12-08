"""Generate Camoufox's native Firefox launch configuration for the Node worker."""
import json
import os
import sys
from pathlib import Path
from playwright._impl._driver import compute_driver_executable

from camoufox.addons import DefaultAddons
from camoufox.server import to_camel_case_dict
from camoufox.utils import launch_options


def main():
    requested = json.load(sys.stdin)
    original_stdout = sys.stdout
    sys.stdout = sys.stderr
    options = launch_options(
        headless=bool(requested.get('headless', False)),
        executable_path=requested.get('executablePath') or os.getenv('CAMOUFOX_EXECUTABLE'),
        os='windows', locale=os.getenv('BROWSER_LOCALE', 'en-US'), humanize=True,
        disable_coop=True,
        main_world_eval=True, exclude_addons=list(DefaultAddons),
    )
    json.dump({
        'options': to_camel_case_dict(options),
        'playwrightPackage': str(Path(compute_driver_executable()[0]).parent / 'package'),
    }, original_stdout)
    original_stdout.flush()


if __name__ == '__main__':
    main()
