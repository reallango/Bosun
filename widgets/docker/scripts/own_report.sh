#!/bin/sh
# Placeholder for the `own_report` dataset. The dataset declares `"runtime": "ownership"`, so core answers it from the
# `owned_objects` table and never runs this script; it exists because a dataset must name a script. If it is ever run,
# it says so rather than pretending to know the report.
printf '{"objects":[],"note":"the ownership report is served by Bosun from owned_objects; this script does not run"}\n'
