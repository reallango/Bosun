#!/bin/sh
# Docker (Linux): the ownership tab's Dismiss button. Core clears the suggestion on the owned_objects row and never runs
# this script; it exists so the action is an ordinary package action (validated, permission-checked, audited).
printf '{"success":true,"message":"Re-attach suggestion dismissed"}\n'
