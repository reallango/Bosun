#!/bin/sh
# Virtual Machines (Linux): checkpoint type and automatic checkpoints are Hyper-V settings, so this script only says
# that plainly. The action is hidden for libvirt VMs; an MCP caller that asks anyway gets this line.
printf 'ERROR: checkpoint settings are a Hyper-V feature.\n'
exit 1
