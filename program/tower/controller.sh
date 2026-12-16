#!/bin/sh
# Starts a controller's omp: on the user's `tower` model role when omp's settings name one, as omp starts on its own otherwise.
# The role is looked up first because omp stops on `--model=@tower` when nobody set it.
# The airport's extensions act only in the process whose pid this is, and `exec` below keeps it: an omp its bash tool starts inherits AIRPORT_PID but has another pid.
export AIRPORT_PID=$$
case "$(omp config get modelRoles --json 2> /dev/null)" in
	*'"tower":'*) exec omp --model=@tower "$@" ;;
esac
exec omp "$@"
