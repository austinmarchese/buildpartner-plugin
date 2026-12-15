@echo off
rem cos-open.cmd: the Windows twin of cos-open. It only hands off to the launcher
rem script through bp-node.cmd and passes the exit code through.
"%~dp0bp-node.cmd" "%~dp0..\scripts\cos-open.mjs" %*
