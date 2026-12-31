#!/usr/bin/env bash
# Ensure the host side GitHub config exists
HOST_GH_CFG=${HOME}/.config/gh
mkdir -p "$HOST_GH_CFG"
chown $(id -u):$(id -g) "$HOST_GH_CFG"
