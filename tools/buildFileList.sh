#!/bin/bash

# buildFileList.sh - Create "files.txt" file listing the files in the Examples
# and Libraries directories for use by project and library open dialogs,
# the built-in VM firmware files in the precompiled directory, and the ESP32
# bootloader and partition images in the esp32 directory.

set -e

# switch to the smallvm directory; the listed paths are relative to the that folder
cd "$(dirname "$0")/.."

# remove .DS_Store files
find Libraries -name ".DS_Store" -type f -delete
find Examples -name ".DS_Store" -type f -delete
find precompiled -name ".DS_Store" -type f -delete
find esp32 -name ".DS_Store" -type f -delete

echo "Creating files.txt"
rm -f app/files.txt
touch app/files.txt
find Libraries -type f >> app/files.txt
find Examples -type f >> app/files.txt
find precompiled -maxdepth 1 -type f -name 'vm_*' >> app/files.txt
find esp32 -maxdepth 1 -type f -name '*.bin' >> app/files.txt

echo "Done!"
