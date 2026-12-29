"""Check the shipped companion art and protect the original Blender project."""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
M3D = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import check_atlas as CA  # noqa: E402

COMMITTED = os.environ.get("TALOS_ATLAS_DIR") or CA.DEFAULT


class ShippedArt(unittest.TestCase):
    def test_each_shipped_set_passes(self):
        for root, skip in ((COMMITTED, ("palette",)), (os.path.join(COMMITTED, "christmas"), ())):
            with self.subTest(root=root):
                self.assertEqual(CA.run(root, quiet=True, skip=skip).fails, [])


class BuildScript(unittest.TestCase):
    """build.sh against a stub Blender that only records how it was called (the script then fails at finish.py, which is not here)"""

    def calls(self):
        tmp = tempfile.mkdtemp(prefix='build-sh-')
        try:
            three = os.path.join(tmp, 'mascot', '3d')
            os.makedirs(three)
            shutil.copy(os.path.join(M3D, 'build.sh'), three)
            log = os.path.join(tmp, 'calls.log')
            stub = os.path.join(tmp, 'blender')
            with open(stub, 'w') as fh:
                fh.write('#!/bin/bash\necho "DESKTOP=${TALOS_DESKTOP:-} $*" >> "%s"\n' % log)
            os.chmod(stub, 0o755)
            env = {k: v for k, v in os.environ.items() if k not in ('CLIPS', 'TALOS_DESKTOP')}
            env.update(BLENDER=stub, RENDER_DIR=os.path.join(tmp, 'r'))
            env['CLIPS'] = 'idle'
            subprocess.run(['bash', os.path.join(three, 'build.sh')], env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            return open(log).read().splitlines()
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_a_partial_build_never_rewrites_the_blend(self):
        c = self.calls()
        self.assertTrue(c, "the partial build never reached Blender")
        self.assertFalse(any('--save' in x for x in c), c)


if __name__ == "__main__":
    unittest.main()
