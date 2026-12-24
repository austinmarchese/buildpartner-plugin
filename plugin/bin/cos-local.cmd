@echo off
rem cos-local.cmd: the Windows twin of cos-local. It only hands off to the
rem script through bp-node.cmd and passes the exit code through.
"%~dp0bp-node.cmd" "%~dp0..\scripts\cos-local-mode.mjs" %*
