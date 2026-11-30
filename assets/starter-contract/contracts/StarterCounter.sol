// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title TapePack Starter Ownable Counter
/// @notice 演示“合约 + 静态前端”最小项目；构造函数显式接收 owner，
///         这样通过 CREATE2 工厂部署时 owner 仍然是传入的钱包，而不是工厂。
contract StarterCounter {
    address public owner;
    uint256 public count;
    string public label;

    event Counted(address indexed who, uint256 value);

    constructor(address initialOwner, string memory initialLabel) {
        require(initialOwner != address(0), "owner=0");
        owner = initialOwner;
        label = initialLabel;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "not owner");
        _;
    }

    function setLabel(string calldata next) external onlyOwner {
        label = next;
    }

    function inc() external {
        count += 1;
        emit Counted(msg.sender, count);
    }

    function transferOwnership(address next) external onlyOwner {
        require(next != address(0), "owner=0");
        owner = next;
    }
}
