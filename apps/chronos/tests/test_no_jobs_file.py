#!/usr/bin/env python3
"""A fresh registry has no jobs. A damaged one is an error."""
import os
import unittest

from api_helpers import Env, api


class NoJobsFile(unittest.TestCase):
    def test_fresh_install_is_empty_but_damage_is_reported(self):
        e = Env([])
        self.addCleanup(e.cleanup)
        path = e.cfg["jobs_file"]
        os.remove(path)
        args = ["due", "--for", "session"]
        self.assertEqual(api(e, args)[0]["due"], [])
        with open(path, "w") as stream:
            stream.write("{not json")
        self.assertEqual(api(e, args, expect=1)[0]["error"]["code"], "registry_unreadable")


if __name__ == "__main__":
    unittest.main()
