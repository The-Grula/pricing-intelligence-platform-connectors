#!/usr/bin/env bash
# Compiles the extension with Microsoft's compiler ("al" must be on the PATH) against Microsoft's symbols.
set -euo pipefail
cd "$(dirname "$0")/../../../.."

extension=src/erps/business-central/extension

feed=https://dynamicssmb2.pkgs.visualstudio.com/DynamicsBCPublicFeeds/_packaging/MSSymbols/nuget/v3
application=28.0.46665.48632
platform=28.0.51101
packages=(
  "microsoft.application.symbols $application"
  "microsoft.baseapplication.symbols.437dbf0e-84ff-417a-965d-ed2bb9650972 $application"
  "microsoft.systemapplication.symbols.63ca2fa4-4f03-4f2b-a480-172fef340d3f $application"
  "microsoft.businessfoundation.symbols.f3552374-a1f2-4356-848e-196002525837 $application"
  "microsoft.platform.symbols $platform"
)

cache=build/symbols
mkdir -p $cache
base=$(curl -fsSL "$feed/index.json" | grep -o 'https://[^"]*/flat2/' | head -1)

for package in "${packages[@]}"; do
  read -r id version <<< "$package"
  [ -e "$cache/$id.done" ] && continue
  curl -fsSL --retry 3 -o "$cache/$id.zip" "$base$id/$version/$id.$version.nupkg"
  unzip -joq "$cache/$id.zip" '*.app' -d $cache
  rm "$cache/$id.zip"
  touch "$cache/$id.done"
done

al compile /project:$extension /packagecachepath:$cache /out:build/GrulaPriceCopy.app
test -s build/GrulaPriceCopy.app
