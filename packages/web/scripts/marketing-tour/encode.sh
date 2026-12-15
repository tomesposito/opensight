#!/bin/sh
# Run from the repo root, after the offline capture and render.
set -eu
tour="${OPENSIGHT_TOUR:-.opensight/tour}"
dest="$tour/assets"
mkdir -p "$dest"

encode() {
  ffmpeg -y -loglevel error -i "$tour/OpenSight.mp4" -an \
    -vf 'scale=1280:720:flags=lanczos' -pix_fmt yuv420p \
    -force_key_frames '0,6,11,17' "$@"
}

encode -c:v libx264 -threads 5 -preset slow -crf 24 -movflags +faststart "$dest/hero.mp4"
encode -c:v libvpx-vp9 -row-mt 1 -threads 6 -deadline good -cpu-used 3 \
  -tile-columns 2 -b:v 0 -crf 36 "$dest/hero.webm"

ffmpeg -y -loglevel error -ss 4.9 -i "$tour/OpenSight.mp4" -frames:v 1 \
  -vf 'scale=1440:810:flags=lanczos' -q:v 2 -pix_fmt yuvj444p "$dest/hero-poster.jpg"
ffmpeg -y -loglevel error -i "$tour/OpenSight.mp4" -an -filter_complex \
  'fps=8,scale=480:-2:flags=lanczos,split[gif][colors];[colors]palettegen=max_colors=160[pal];[gif][pal]paletteuse=dither=none:diff_mode=rectangle' \
  -loop 0 "$dest/opensight-tour.gif"
