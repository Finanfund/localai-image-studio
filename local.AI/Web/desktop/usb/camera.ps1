# Private, binary stdout protocol. The parent passes only a verb and a session ID.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Devices.Portable.StorageDevice, Windows.Devices.Portable, ContentType=WindowsRuntime]
$null = [Windows.Devices.Enumeration.DeviceInformation, Windows.Devices.Enumeration, ContentType=WindowsRuntime]
$null = [Windows.Devices.Enumeration.DeviceInformationCollection, Windows.Devices.Enumeration, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFolder, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType=WindowsRuntime]
$null = [Windows.Storage.Search.QueryOptions, Windows.Storage.Search, ContentType=WindowsRuntime]
$null = [Windows.Storage.Search.CommonFileQuery, Windows.Storage.Search, ContentType=WindowsRuntime]
$null = [Windows.Storage.FileProperties.BasicProperties, Windows.Storage.FileProperties, ContentType=WindowsRuntime]
$null = [Windows.Storage.FileProperties.StorageItemThumbnail, Windows.Storage.FileProperties, ContentType=WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime]
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetParameters().Count -eq 1 -and
        $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
}
$properties = [string[]]@('System.Size','System.DateModified','System.Photo.DateTaken',
    'System.Image.HorizontalSize','System.Image.VerticalSize','System.Photo.CameraModel')
$mimeTypes = @{'.jpg'='image/jpeg'; '.jpeg'='image/jpeg'; '.png'='image/png'; '.webp'='image/webp'
    '.gif'='image/gif'; '.bmp'='image/bmp'; '.heic'='image/heic'; '.heif'='image/heif'
    '.tif'='image/tiff'; '.tiff'='image/tiff'}
$maxBytes = 256MB
$catalog = @{}
$outputStream = [Console]::OpenStandardOutput()
$utf8 = [Text.UTF8Encoding]::new($false)

function Wait-Result($Operation, [type]$ResultType) {
    $task = $asTask.MakeGenericMethod($ResultType).Invoke($null, @($Operation))
    return ,$task.GetAwaiter().GetResult()
}

function Test-UsbDevice($Device) {
    $instance = $null
    foreach ($item in $Device.Properties) {
        if ($item.Key -eq 'System.Devices.DeviceInstanceId') {$instance = $item.Value; break}
    }
    $mtp = $false
    $usb = $false
    $keys = 'DEVPKEY_Device_Parent','DEVPKEY_Device_DriverInfPath','DEVPKEY_Device_CompatibleIds','DEVPKEY_Device_Service'
    for ($i = 0; $i -lt 12 -and $instance; $i++) {
        if ($instance -match '^USB\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}') {$usb = $true}
        $parent = $null
        foreach ($p in @(Get-PnpDeviceProperty -InstanceId $instance -KeyName $keys -ErrorAction SilentlyContinue)) {
            if ($p.KeyName -eq 'DEVPKEY_Device_Parent') {$parent = [string]$p.Data; continue}
            if (@($p.Data) -match '^(wpdmtp\.inf|WUDFWpdMtp|USB\\MS_COMP_MTP.*|MTP)$') {$mtp = $true}
        }
        if ($usb -and $mtp) {return $true}
        if (!$parent -or $parent -eq $instance -or $instance -match '^USB\\ROOT_HUB') {break}
        $instance = $parent
    }
    return $false
}

function Find-Folder($Folder, [string]$Name) {
    try {
        return ,(Wait-Result ($Folder.GetFolderAsync($Name)) ([Windows.Storage.StorageFolder]))
    } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause.HResult -in -2147024894, -2147024893) {return $null}
        throw
    }
}

function Get-CameraFolders {
    $selector = [Windows.Devices.Portable.StorageDevice]::GetDeviceSelector()
    $op = [Windows.Devices.Enumeration.DeviceInformation]::FindAllAsync(
        $selector, [string[]]@('System.Devices.DeviceInstanceId'))
    $devices = Wait-Result $op ([Windows.Devices.Enumeration.DeviceInformationCollection])
    $usb = @($devices | Where-Object {Test-UsbDevice $_})
    if ($usb.Count -eq 0) {throw 'none'}
    if ($usb.Count -gt 1) {throw 'many'}
    $root = [Windows.Devices.Portable.StorageDevice]::FromId($usb[0].Id)
    # WPD device root children represent storage volumes. Probe only the two
    # fixed folder names on each volume. Some providers present one volume directly.
    $dcim = Find-Folder $root 'DCIM'
    if ($dcim) {
        $camera = Find-Folder $dcim 'Camera'
        if ($camera) {return $camera}
        throw 'folder'
    }
    $volumes = Wait-Result ($root.GetFoldersAsync()) ([Collections.Generic.IReadOnlyList[Windows.Storage.StorageFolder]])
    $found = $false
    foreach ($volume in $volumes) {
        $dcim = Find-Folder $volume 'DCIM'
        if (!$dcim) {continue}
        $camera = Find-Folder $dcim 'Camera'
        if ($camera) {$found = $true; $camera}
    }
    if (!$found) {throw 'folder'}
}

function Get-CameraIndex {
    $catalog.Clear()
    $next = @{}
    $rows = [Collections.Generic.List[object]]::new()
    foreach ($folder in @(Get-CameraFolders)) {
        $options = [Windows.Storage.Search.QueryOptions]::new('DefaultQuery', [string[]]@())
        $options.FolderDepth = 'Shallow'
        $options.SetPropertyPrefetch('None', $properties)
        $query = $null
        try {
            if ($folder.AreQueryOptionsSupported($options)) {
                $query = $folder.CreateFileQueryWithOptions($options)
            }
        } catch [System.NotSupportedException] {}
        $offset = 0
        do {
            if ($query) {$op = $query.GetFilesAsync([uint32]$offset, [uint32]128)}
            else {$op = $folder.GetFilesAsync('DefaultQuery', [uint32]$offset, [uint32]128)}
            $files = Wait-Result $op ([Collections.Generic.IReadOnlyList[Windows.Storage.StorageFile]])
            $pageLength = 0
            foreach ($file in $files) {
                $pageLength++
                $mime = $mimeTypes[$file.FileType]
                if (!$mime) {continue}
                $name = $file.Name
                if (!$name -or $name.Length -gt 255 -or $name -match '[\\/\x00-\x1f]') {continue}
                $metadata = @{}
                try {
                    $values = Wait-Result ($file.Properties.RetrievePropertiesAsync($properties)) (
                        [Collections.Generic.IDictionary[string,object]])
                    foreach ($item in $values) {$metadata[$item.Key] = $item.Value}
                } catch {
                    # MTP drivers do not all expose the image property set.
                    # The fallback below still checks that the file is accessible.
                }
                $size = [long]$metadata['System.Size']
                $date = $metadata['System.Photo.DateTaken']
                if (!$date) {$date = $metadata['System.DateModified']}
                if (!$size -or !$date) {
                    $basic = Wait-Result ($file.GetBasicPropertiesAsync()) ([Windows.Storage.FileProperties.BasicProperties])
                    $size = $basic.Size
                    if (!$date) {$date = $basic.DateModified}
                }
                if ($size -le 0) {continue}
                $created = if ($date) {([DateTimeOffset]$date).ToUnixTimeSeconds()} else {0}
                $id = [Guid]::NewGuid().ToString('N')
                $next[$id] = @{file=$file; mime=$mime; size=$size}
                $rows.Add(@{id=$id; name=$name; size=$size; created=$created
                    width=[int]$metadata['System.Image.HorizontalSize']; height=[int]$metadata['System.Image.VerticalSize']
                    camera=[string]$metadata['System.Photo.CameraModel']})
                if ($rows.Count -gt 100000) {throw 'catalog'}
            }
            $offset += $pageLength
            if ($pageLength) {Write-Header @{count=$rows.Count}}
        } while ($pageLength -eq 128)
    }
    $json = ConvertTo-Json -InputObject $rows.ToArray() -Depth 3 -Compress
    $bytes = $utf8.GetBytes($json)
    if ($bytes.Length -gt 32MB) {throw 'catalog'}
    $script:catalog = $next
    return ,$bytes
}

function Write-Header($Header) {
    $bytes = $utf8.GetBytes((ConvertTo-Json $Header -Compress) + "`n")
    $outputStream.Write($bytes, 0, $bytes.Length)
    $outputStream.Flush()
}

function Write-Photo($Entry, $Kind) {
    $resource = $null
    $inputStream = $null
    $stream = $null
    try {
        $mime = $Entry.mime
        if ($Kind -eq 'thumb') {
            try {
                $tile = Wait-Result ($Entry.file.GetThumbnailAsync('PicturesView', 320, 'ReturnOnlyIfCached')) (
                    [Windows.Storage.FileProperties.StorageItemThumbnail])
                if ($tile -and $tile.Type -eq 'Image' -and $tile.ContentType -in 'image/jpeg','image/png' -and
                    $tile.Size -gt 0 -and $tile.Size -le 4MB) {
                    $resource = $tile
                    $mime = $tile.ContentType
                } elseif ($tile) {$tile.Dispose()}
            } catch {} # MTP devices need not advertise a thumbnail resource.
        }
        if (!$resource) {
            if ($Entry.size -gt $maxBytes) {throw 'large'}
            $resource = Wait-Result ($Entry.file.OpenReadAsync()) ([Windows.Storage.Streams.IRandomAccessStreamWithContentType])
            if ([long]$resource.Size -ne $Entry.size) {throw 'stale'}
        }
        $remaining = [long]$resource.Size
        if ($remaining -le 0 -or $remaining -gt $maxBytes) {throw 'large'}
        $inputStream = $resource.GetInputStreamAt(0)
        $stream = [IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($inputStream)
        Write-Header @{mime=$mime; size=$remaining}
        $script:writing = $true
        $buffer = [byte[]]::new(65536)
        while ($remaining -gt 0) {
            $n = $stream.Read($buffer, 0, [int][Math]::Min([long]$buffer.Length, $remaining))
            if ($n -eq 0) {throw 'stale'}
            $outputStream.Write($buffer, 0, $n)
            $remaining -= $n
        }
        $outputStream.Flush()
        $script:writing = $false
    } finally {
        if ($stream) {$stream.Dispose()}
        elseif ($inputStream) {$inputStream.Dispose()}
        if ($resource) {$resource.Dispose()}
    }
}

while ($null -ne ($command = [Console]::ReadLine())) {
    $script:writing = $false
    try {
        if ($command -ceq 'scan') {
            $data = Get-CameraIndex
            Write-Header @{mime='application/json'; size=$data.Length}
            $script:writing = $true
            $outputStream.Write($data, 0, $data.Length)
            $outputStream.Flush()
            $script:writing = $false
            $data = $null
        } elseif ($command -cmatch '^(thumb|preview|image) ([a-f0-9]{32})$') {
            $entry = $catalog[$Matches[2]]
            if (!$entry) {throw 'stale'}
            Write-Photo $entry $Matches[1]
        } else {throw 'stale'}
    } catch {
        if ($script:writing) {exit 1}
        $reason = $_.Exception.Message
        if ($reason -notin 'none','many','folder','stale','large','catalog') {$reason = 'device'}
        Write-Header @{error=$reason}
    }
}
