#!/bin/bash
# We used to query the latest electron version, now we read it from
# package.json, where we pin it and update it regularly.
#echo "Querying latest electron version..."
#tag=`curl --silent -m 10 --connect-timeout 5 "https://api.github.com/repos/electron/electron/releases/latest" | grep tag_name | sed -E 's/.*"([^"]+)".*/\1/'`

electron_version=`grep "electron\":" package.json | sed -E "s/.*electron\": \"\^?(.*)\"/\1/"`
tag="v$electron_version"
system=$1
version=$2

# build files.txt
../tools/buildFileList.sh

echo "Building MicroBlocks v$version with electron version $electron_version for $system"

if test -n "$version"; then
	sed -i.bak -E "s/(.*version.*)\".*\"/\1\"$version\"/" package.json
fi

if [[ "$system" == 'all' || "$system" == 'linux' ]]; then
./packagers/linux/prepack.sh $tag
echo "Linux file tree built"
fi

# don't build macos for 'all' because it needs to be manually signed
if [[ "$system" == 'macos' ]]; then
./packagers/macos/prepack.sh $tag
echo "MacOS file tree built"
fi

if [[ "$system" == 'all' || "$system" == 'windows' ]]; then
./packagers/windows/prepack.sh $tag
echo "Windows file tree built"
fi

echo "Ensuring 'out' directory exists"
mkdir -p out
cd out

echo "Creating standalone zip releases..."

if [[ "$system" == 'all' || "$system" == 'linux' ]]; then
echo "Zipping Linux release..."
rm -rf microblocks-linux
mv ../prepack/linux microblocks-linux
rm -f microblocks-linux.zip
zip -rq microblocks-linux.zip microblocks-linux
echo "Building .deb installer..."
cd ../packagers/linux/deb/
./build-deb.sh ../../../out/microblocks-linux ../../../out $version amd64
cd ../../../out
rm -rf microblocks-linux
fi

if [[ "$system" == 'macos' ]]; then
# the MacOS .zip file is not signed so it won't run (MacOS says it is corrupted)
# thus, do not build Mac app for 'all' so that it doesn't get built for releases
# it must be manually built, signed, and uplaoded by an Apple developer (currently John)
echo "Zipping MacOS release..."
rm -rf MicroBlocks.app
mv ../prepack/macos/MicroBlocks.app .
rm -f microblocks-macos.zip
zip -ryq microblocks-macos.zip MicroBlocks.app
rm -rf MicroBlocks.app
fi

if [[ "$system" == 'all' || "$system" == 'windows' ]]; then
echo "Zipping Windows release..."
rm -f microblocks-windows
mv ../prepack/windows microblocks-windows
rm -f microblocks-windows.zip
zip -rq microblocks-windows.zip microblocks-windows
cd ../packagers/windows/
./build-installer.sh ../../out/microblocks-windows ../../out $version
cd ../../out
rm -rf microblocks-windows
fi

exit 0
echo "Cleaning up..."
cd ..
rm -rf prepack
