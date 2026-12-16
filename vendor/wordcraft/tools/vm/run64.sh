export LD_LIBRARY_PATH=/tmp/q/root/usr/lib/x86_64-linux-gnu:/tmp/q/root/lib/x86_64-linux-gnu QEMU_MODULE_DIR=/tmp/q/root/usr/lib/x86_64-linux-gnu/qemu
cd /tmp; rm -f mon.sock
exec q/root/usr/bin/qemu-system-x86_64 -L /tmp/bios -m 768 -hda /tmp/xp.qcow2 -display none -monitor unix:/tmp/mon.sock,server,nowait -vga std "$@"
