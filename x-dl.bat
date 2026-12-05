@echo off
chcp 65001 >nul
rem 双击无参数会显示帮助；也可以把推文链接或 urls.txt 直接拖到这个 bat 上
python "%~dp0x_dl.py" %*
if errorlevel 1 pause
