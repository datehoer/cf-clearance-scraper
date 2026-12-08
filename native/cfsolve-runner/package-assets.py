"""Copy the pinned solver's profiles and upstream license notices into the image."""
import json
import pathlib
import shutil
import sys

metadata = json.loads(pathlib.Path(sys.argv[1]).read_text())
package = next(package for package in metadata['packages'] if package['name'] == 'cfsolve')
source = pathlib.Path(package['manifest_path']).parent
destination = pathlib.Path(sys.argv[2])
shutil.copytree(source / 'profiles', destination / 'profiles')
licenses = destination / 'licenses'
licenses.mkdir()
for name, relative in {
    'cfsolve-MIT': 'LICENSE',
    'btls-sys-MIT': 'vendor/btls-sys/LICENSE-MIT',
    'BoringSSL': 'vendor/btls-sys/deps/boringssl/LICENSE',
    'wreq-Apache-2.0': 'vendor/wreq/LICENSE',
    'http2-MIT': 'vendor/http2/LICENSE',
}.items():
    shutil.copyfile(source / relative, licenses / name)
