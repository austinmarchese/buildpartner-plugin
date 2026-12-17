@echo off
rem cos-app.cmd: the Windows twin of cos-app. It only hands off to the launcher
rem script through bp-node.cmd and passes the exit code through.
"%~dp0bp-node.cmd" "%~dp0..\scripts\cos-app.mjs" %*
